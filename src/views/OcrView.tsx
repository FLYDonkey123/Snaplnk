import { getCurrentWindow } from '@tauri-apps/api/window'
import { useLayoutEffect, useEffect, useMemo, useRef, useState } from 'react'
import { ToolIcon } from '../components/icons'
import { createId } from '../engine/annotationEngine'
import {
  buildUnifiedTranslatorOptions,
  decodeTranslatorValue,
  DEFAULT_ACTIVE_TRANSLATOR,
  DEFAULT_CONFIG,
  encodeTranslatorValue,
  getTranslatorDisplayName,
  mergeTraditionalEngines,
  readExtendedMeta,
  resolveActiveTranslator,
  TRADITIONAL_ENGINE_PRESETS,
  type ActiveTranslator,
  type AppConfig,
  type ExtendedConfigMeta,
} from '../engine/configModel'
import {
  aggregateBlocksIntoParagraphs,
  applyProfileDownloadProgress,
  computeOverlayFontSize,
  createDefaultOcrModelInfo,
  createDefaultOcrModelMap,
  exportOverlayPng,
  formatBytes,
  hasRenderableOverlayBoxes,
  isModelMissing,
  isModelNotDownloadedError,
  mergeBlockLines,
  normalizeOcrProfile,
  OCR_PROFILE_META,
  resolveBlocksForGranularity,
  sampleBlockColors,
  type OcrDisplayGranularity,
  type OcrEngineTrack,
  type OcrModelInfo,
  type OcrProfile,
  type OcrSessionPayload,
  type OcrTab,
  type OcrTextBlock,
  type TranslateViewMode,
} from '../engine/ocrSession'
import {
  applyStreamChunk,
  beginStream,
  cancelStream,
  createInitialStreamState,
  extractErrorCode,
  failStream,
  normalizeTargetLanguage,
  TARGET_LANGUAGES,
  type StreamState,
  type TargetLanguageCode,
} from '../engine/translateSession'
import { frameUrl } from '../frame'
import { call, errorText, isTauri } from '../ipc/client'
import { getConfig, hasSecret, saveConfig } from '../ipc/config'
import {
  cancelOcrModelDownload,
  getOcrModelStatus,
  getOcrSession,
  readPreviewOcrSession,
  recognizeOcr,
  startOcrModelDownload,
  subscribeOcrDownloadProgress,
  subscribeOcrSession,
  translateBlocks,
  translateImageWithVlm,
} from '../ipc/ocr'
import { cancelTranslateStream, subscribeTranslationChunks } from '../ipc/translate'
import { loadPinImage, pngBlob } from '../pins/store'

function parseInitialSessionFromUrl(): OcrSessionPayload | null {
  const hashQuery = location.hash.split('?')[1] ?? ''
  const searchParams = new URLSearchParams(location.search)
  const hashParams = new URLSearchParams(hashQuery)
  const get = (key: string) => searchParams.get(key) ?? hashParams.get(key)
  const frameId = get('frameId')
  if (!frameId) return null
  const rawTab = get('tab') ?? get('initialTab')
  const rawX = get('x')
  const rawY = get('y')
  const x = rawX !== null ? Number(rawX) : Number.NaN
  const y = rawY !== null ? Number(rawY) : Number.NaN
  const width = Number(get('width') ?? get('w'))
  const height = Number(get('height') ?? get('h'))
  return {
    frameId,
    ...(Number.isFinite(x) ? { x: Math.round(x) } : {}),
    ...(Number.isFinite(y) ? { y: Math.round(y) } : {}),
    width: Number.isFinite(width) && width > 0 ? Math.round(width) : 0,
    height: Number.isFinite(height) && height > 0 ? Math.round(height) : 0,
    initialTab: rawTab === 'ocr' ? 'ocr' : 'translate',
    source: 'manual',
  }
}

async function makeDemoOcrImage(): Promise<{ blob: Blob; canvas: HTMLCanvasElement; width: number; height: number }> {
  const width = 560
  const height = 220
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('无法创建 OCR 预览图')
  const grad = ctx.createLinearGradient(0, 0, width, height)
  grad.addColorStop(0, '#e8f3ff')
  grad.addColorStop(1, '#f4f0ff')
  ctx.fillStyle = grad
  ctx.fillRect(0, 0, width, height)
  ctx.fillStyle = '#1a1a1a'
  ctx.font = '600 20px "Segoe UI Variable", "Segoe UI", sans-serif'
  ctx.fillText('SnapInk Desktop Capture & Translation', 42, 62)
  ctx.font = '400 16px "Segoe UI Variable", "Segoe UI", sans-serif'
  ctx.fillText('Instant offline OCR paired with streaming LLM', 42, 114)
  ctx.fillText('Supports in-place overlay and side-by-side comparison.', 42, 152)
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
  if (!blob) throw new Error('预览 PNG 创建失败')
  return { blob, canvas, width, height }
}

function downloadPng(bytes: Uint8Array, filename: string): void {
  const url = URL.createObjectURL(pngBlob(bytes))
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function isValidRectObj(value: unknown): value is { x: number; y: number; width: number; height: number } {
  if (!value || typeof value !== 'object') return false
  const rect = value as Record<string, unknown>
  return (
    typeof rect.width === 'number' &&
    typeof rect.height === 'number' &&
    rect.width > 0 &&
    rect.height > 0 &&
    typeof (rect.x ?? 0) === 'number' &&
    typeof (rect.y ?? 0) === 'number'
  )
}

function parseVlmStructuredBlocks(raw: unknown, imgWidth: number, imgHeight: number): OcrTextBlock[] | null {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && 'blocks' in raw && Array.isArray((raw as { blocks: unknown }).blocks)
      ? (raw as { blocks: unknown[] }).blocks
      : null
  if (!list || list.length === 0) return null
  const out: OcrTextBlock[] = []
  list.forEach((entry, idx) => {
    if (!entry || typeof entry !== 'object') return
    const item = entry as Record<string, unknown>
    const text = typeof item.text === 'string' ? item.text : ''
    const translatedText =
      typeof item.translatedText === 'string'
        ? item.translatedText
        : typeof item.translation === 'string'
          ? item.translation
          : ''
    const explicitBox = isValidRectObj(item.box)
      ? item.box
      : isValidRectObj(item.rect)
        ? item.rect
        : null
    const fallbackBounds = isValidRectObj(item.bounds) ? item.bounds : null
    const chosen = explicitBox ?? fallbackBounds
    if (!chosen && !text.trim() && !translatedText.trim()) return

    const syntheticFullImage =
      !explicitBox &&
      Boolean(fallbackBounds) &&
      list.length === 1 &&
      imgWidth > 0 &&
      imgHeight > 0 &&
      Number(fallbackBounds!.x ?? 0) <= 1 &&
      Number(fallbackBounds!.y ?? 0) <= 1 &&
      fallbackBounds!.width >= imgWidth - 1 &&
      fallbackBounds!.height >= imgHeight - 1

    const hasBox = Boolean(chosen) && !syntheticFullImage
    out.push({
      id: typeof item.id === 'string' && item.id ? item.id : `vlm-${idx + 1}`,
      text,
      translatedText,
      bounds: chosen
        ? {
            x: Number(chosen.x ?? 0),
            y: Number(chosen.y ?? 0),
            width: chosen.width,
            height: chosen.height,
          }
        : { x: 0, y: 0, width: 0, height: 0 },
      hasBox,
      confidence: typeof item.confidence === 'number' ? item.confidence : 0.95,
      bgColor: typeof item.bgColor === 'string' ? item.bgColor : '#ffffff',
      fgColor: typeof item.fgColor === 'string' ? item.fgColor : '#1a1a1a',
    })
  })
  return out.length > 0 ? out : null
}

export function OcrView() {
  useEffect(() => {
    const escape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.repeat) return
      // Native popups consume Escape in Edge. Also guard synthetic events on an open select.
      if (e.target instanceof HTMLSelectElement && CSS.supports('selector(:open)') && e.target.matches(':open')) return
      e.preventDefault()
      if (isTauri()) void getCurrentWindow().close()
      else window.close()
    }
    window.addEventListener('keydown', escape)
    return () => window.removeEventListener('keydown', escape)
  }, [])
  const [config, setConfig] = useState<AppConfig>(() => structuredClone(DEFAULT_CONFIG))
  const [meta, setMeta] = useState<ExtendedConfigMeta>(() => readExtendedMeta())
  const [secretStatus, setSecretStatus] = useState<Record<string, boolean>>({})
  const [translator, setTranslator] = useState<ActiveTranslator>(() => ({ ...DEFAULT_ACTIVE_TRANSLATOR }))
  const [configState, setConfigState] = useState<'loading' | 'ready' | 'error'>('loading')
  const [session, setSession] = useState<OcrSessionPayload | null>(() => parseInitialSessionFromUrl())
  const [tab, setTab] = useState<OcrTab>(() => parseInitialSessionFromUrl()?.initialTab ?? 'translate')
  const [viewMode, setViewMode] = useState<TranslateViewMode>('overlay')
  const [granularity, setGranularity] = useState<OcrDisplayGranularity>('paragraph')
  const [engineTrack, setEngineTrack] = useState<OcrEngineTrack>('ocr_llm')
  const [targetLang, setTargetLang] = useState<TargetLanguageCode>('zh-CN')
  const [smartMerge, setSmartMerge] = useState(true)

  const [imageUrl, setImageUrl] = useState<string | null>(null)
  const [imageSize, setImageSize] = useState<{ width: number; height: number }>({ width: 0, height: 0 })
  const [displaySize, setDisplaySize] = useState<{ width: number; height: number }>({ width: 0, height: 0 })
  const [ocrModels, setOcrModels] = useState<Record<OcrProfile, OcrModelInfo>>(createDefaultOcrModelMap)
  const [lineBlocks, setLineBlocks] = useState<OcrTextBlock[]>([])
  const [paragraphBlocks, setParagraphBlocks] = useState<OcrTextBlock[]>([])
  const [ocrEditableText, setOcrEditableText] = useState('')
  const [vlmStream, setVlmStream] = useState<StreamState>(createInitialStreamState)

  const [loading, setLoading] = useState(false)
  const [lastRunMeta, setLastRunMeta] = useState<{ engine: string; elapsedMs: number } | null>(null)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [modelMissingError, setModelMissingError] = useState(false)
  const [activeBlockId, setActiveBlockId] = useState<string | null>(null)
  const [hoverTip, setHoverTip] = useState<{ text: string; x: number; y: number } | null>(null)
  const [busyAction, setBusyAction] = useState(false)
  const [toast, setToast] = useState<string | null>(null)

  const baseCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const canvasFrameIdRef = useRef<string | null>(null)
  const activeFrameIdRef = useRef<string | null>(parseInitialSessionFromUrl()?.frameId ?? null)
  const imgRef = useRef<HTMLImageElement | null>(null)
  const comparisonRef = useRef<HTMLDivElement>(null)
  const runSeqRef = useRef(0)
  const sessionPushedRef = useRef(false)
  const vlmStreamRef = useRef(vlmStream)
  vlmStreamRef.current = vlmStream
  const toastTimerRef = useRef<number | null>(null)
  const autoRunAfterDownloadRef = useRef(false)
  const configRef = useRef(config)
  configRef.current = config
  const granularityRef = useRef<OcrDisplayGranularity>(granularity)
  granularityRef.current = granularity
  const lineBlocksRef = useRef<OcrTextBlock[]>(lineBlocks)
  lineBlocksRef.current = lineBlocks
  const paragraphBlocksRef = useRef<OcrTextBlock[]>(paragraphBlocks)
  paragraphBlocksRef.current = paragraphBlocks
  const activeOcrProfile: OcrProfile = normalizeOcrProfile(config.ocrProfile)
  const activeOcrProfileRef = useRef<OcrProfile>(activeOcrProfile)
  activeOcrProfileRef.current = activeOcrProfile
  const modelInfo = ocrModels[activeOcrProfile]
  const modelOpSeqRef = useRef<Record<OcrProfile, number>>({ mobile: 0, server: 0 })
  const blocks = useMemo(
    () => resolveBlocksForGranularity(lineBlocks, paragraphBlocks, granularity),
    [lineBlocks, paragraphBlocks, granularity],
  )
  const configLoadedRef = useRef(false)
  const translatorRef = useRef<ActiveTranslator | null>(null)
  const lastDiskActiveKeyRef = useRef<string | null>(null)
  const configLoadSeqRef = useRef(0)
  const userSwitchSeqRef = useRef(0)
  const saveConfigPromiseRef = useRef<Promise<void> | null>(null)
  const aliveRef = useRef(true)

  function isTranslatorValidIn(candidate: ActiveTranslator, cfg: AppConfig): boolean {
    if (candidate.kind === 'traditional') {
      return mergeTraditionalEngines(cfg.engines).some((e) => e.id === candidate.id && e.enabled)
    }
    return cfg.providers.some((p) => p.id === candidate.id)
  }

  async function refreshConfigAndSecrets(options?: { blockPipelineUntilReady?: boolean }): Promise<boolean> {
    const loadSeq = ++configLoadSeqRef.current
    const switchSeqAtStart = userSwitchSeqRef.current
    if (options?.blockPipelineUntilReady) {
      setConfigState('loading')
    }
    if (saveConfigPromiseRef.current) {
      try {
        await saveConfigPromiseRef.current
      } catch {
        // Ignore save failure before reloading
      }
    }
    try {
      const loaded = await getConfig()
      if (!aliveRef.current || loadSeq !== configLoadSeqRef.current) return false
      const nextMeta = readExtendedMeta()
      const traditionalSecretIds = TRADITIONAL_ENGINE_PRESETS
        .map((preset) => preset.secretProviderId)
        .filter((id): id is string => Boolean(id))
      const allIds = [...loaded.providers.map((p) => p.id), ...traditionalSecretIds]
      const entries = await Promise.all(
        allIds.map(async (id) => {
          try {
            return [id, await hasSecret(id)] as const
          } catch {
            return [id, false] as const
          }
        }),
      )
      if (!aliveRef.current || loadSeq !== configLoadSeqRef.current) return false
      const secrets = Object.fromEntries(entries)
      const resolved = resolveActiveTranslator(loaded, secrets, nextMeta.providerMeta)
      const diskKey = loaded.activeTranslator ? encodeTranslatorValue(loaded.activeTranslator) : null

      configLoadedRef.current = true
      configRef.current = loaded
      setConfig(loaded)
      setMeta(nextMeta)
      setSecretStatus(secrets)
      setTargetLang(normalizeTargetLanguage(loaded.targetLanguage))
      const nextProfile = normalizeOcrProfile(loaded.ocrProfile)
      const profileChanged = activeOcrProfileRef.current !== nextProfile
      activeOcrProfileRef.current = nextProfile
      if (profileChanged) setModelMissingError(false)
      void getOcrModelStatus(nextProfile)
        .then((info) => {
          if (aliveRef.current) {
            setOcrModels((prev) => ({ ...prev, [nextProfile]: info }))
          }
        })
        .catch(() => {})

      const diskChanged = lastDiskActiveKeyRef.current !== null && diskKey !== lastDiskActiveKeyRef.current
      lastDiskActiveKeyRef.current = diskKey

      // Preserve the user's explicit in-window selection when reusing the window unless Settings changed disk config.
      if (userSwitchSeqRef.current === switchSeqAtStart) {
        const currentSelected = translatorRef.current
        const nextTranslator =
          currentSelected && !diskChanged && isTranslatorValidIn(currentSelected, loaded)
            ? currentSelected
            : resolved
        translatorRef.current = nextTranslator
        setTranslator(nextTranslator)
      }
      setConfigState('ready')
      return true
    } catch (error) {
      if (!aliveRef.current || loadSeq !== configLoadSeqRef.current) return false
      if (!configLoadedRef.current) {
        setConfigState('error')
        setErrorMessage(`读取翻译配置失败：${errorText(error)}`)
      } else if (options?.blockPipelineUntilReady) {
        // Keep previously loaded valid config & selected engine if a background refresh fails
        setConfigState('ready')
      }
      return false
    }
  }

  function notify(message: string) {
    setToast(message)
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current)
    toastTimerRef.current = window.setTimeout(() => {
      setToast((current) => (current === message ? null : current))
      toastTimerRef.current = null
    }, 2400)
  }

  useEffect(() => {
    let alive = true
    aliveRef.current = true

    void refreshConfigAndSecrets({ blockPipelineUntilReady: true })
    void Promise.all([
      getOcrModelStatus('mobile').catch(() => createDefaultOcrModelInfo('mobile')),
      getOcrModelStatus('server').catch(() => createDefaultOcrModelInfo('server')),
    ]).then(([mobile, server]) => {
      if (alive) setOcrModels({ mobile, server })
    })

    const onFocus = () => {
      void refreshConfigAndSecrets()
    }
    window.addEventListener('focus', onFocus)

    const applyIncomingSession = (incoming: OcrSessionPayload) => {
      runSeqRef.current += 1
      if (vlmStreamRef.current.activeRequestId) {
        const oldId = vlmStreamRef.current.activeRequestId
        const cancelled = cancelStream(vlmStreamRef.current)
        vlmStreamRef.current = cancelled
        setVlmStream(cancelled)
        void cancelTranslateStream(oldId)
      }
      baseCanvasRef.current = null
      canvasFrameIdRef.current = null
      activeFrameIdRef.current = incoming.frameId
      setImageUrl(null)
      setImageSize({ width: 0, height: 0 })
      setDisplaySize({ width: 0, height: 0 })
      setSession(incoming)
      setTab(incoming.initialTab ?? 'translate')
      setLineBlocks([])
      setParagraphBlocks([])
      setOcrEditableText('')
      setLastRunMeta(null)
      setErrorMessage(null)
      setModelMissingError(false)
      setActiveBlockId(null)
      setHoverTip(null)
      setLoading(false)
      void refreshConfigAndSecrets({ blockPipelineUntilReady: true })
    }

    const offSession = subscribeOcrSession((incoming) => {
      if (!alive) return
      sessionPushedRef.current = true
      applyIncomingSession(incoming)
    })

    // Pull active session once right after subscribing to prevent missing the first ocr:session push on window cold start
    if (isTauri()) {
      void getOcrSession().then((pulled) => {
        if (!alive || !pulled || sessionPushedRef.current) return
        applyIncomingSession(pulled)
      })
    }

    const offProgress = subscribeOcrDownloadProgress((update) => {
      if (!alive) return
      const targetProfile = update.profile ? normalizeOcrProfile(update.profile) : activeOcrProfileRef.current
      setOcrModels((prev) => {
        const prevSlot = prev[targetProfile]
        const nextMap = applyProfileDownloadProgress(prev, update, targetProfile)
        if (nextMap[targetProfile].state === 'ready' && prevSlot.state !== 'ready') {
          if (targetProfile === activeOcrProfileRef.current) {
            setModelMissingError(false)
          }
          if (autoRunAfterDownloadRef.current && targetProfile === activeOcrProfileRef.current) {
            autoRunAfterDownloadRef.current = false
            void getOcrModelStatus(targetProfile)
              .then((fresh) => {
                if (alive) setOcrModels((curr) => ({ ...curr, [targetProfile]: fresh }))
              })
              .catch(() => {})
          }
        }
        return nextMap
      })
    })

    const offChunks = subscribeTranslationChunks((chunk) => {
      if (!alive) return
      const next = applyStreamChunk(vlmStreamRef.current, chunk)
      if (next === vlmStreamRef.current) return
      vlmStreamRef.current = next
      setVlmStream(next)
      if (chunk.done) setLoading(false)
    })

    if (!isTauri() && !parseInitialSessionFromUrl()) {
      const cached = readPreviewOcrSession()
      if (cached) {
        applyIncomingSession(cached)
      } else {
        applyIncomingSession({
          frameId: 'demo-ocr',
          width: 560,
          height: 220,
          initialTab: 'translate',
          source: 'manual',
        })
      }
    }

    return () => {
      alive = false
      aliveRef.current = false
      window.removeEventListener('focus', onFocus)
      offSession()
      offProgress()
      offChunks()
      if (vlmStreamRef.current.activeRequestId) {
        void cancelTranslateStream(vlmStreamRef.current.activeRequestId)
      }
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current)
    }
  }, [])

  // Load session frame image into untainted canvas for color sampling & overlay PNG export
  useEffect(() => {
    if (!session) return
    let alive = true
    let ownedUrl: string | null = null

    async function loadFrame() {
      const current = session!
      activeFrameIdRef.current = current.frameId
      baseCanvasRef.current = null
      canvasFrameIdRef.current = null
      setImageUrl(null)
      setImageSize({ width: 0, height: 0 })
      setDisplaySize({ width: 0, height: 0 })
      if (configLoadedRef.current) {
        setErrorMessage(null)
      }
      try {
        let blob: Blob | null = null
        if (isTauri() && current.frameId && current.frameId !== 'demo-ocr') {
          const url = frameUrl({
            frameId: current.frameId,
            bounds: { x: 0, y: 0, width: Math.max(1, current.width), height: Math.max(1, current.height) },
            format: 'png',
          })
          const response = await fetch(url)
          if (!response.ok) throw new Error(`截屏帧不可用 (${response.status})`)
          blob = await response.blob()
        } else {
          const pinCached = current.frameId ? await loadPinImage(current.frameId).catch(() => null) : null
          if (pinCached) {
            blob = pngBlob(pinCached.png)
          } else {
            const demo = await makeDemoOcrImage()
            blob = demo.blob
          }
        }
        if (!alive || !blob || activeFrameIdRef.current !== current.frameId) return
        ownedUrl = URL.createObjectURL(blob)
        const img = new Image()
        img.src = ownedUrl
        await img.decode()
        if (!alive || activeFrameIdRef.current !== current.frameId) return

        const w = img.naturalWidth || current.width || 1
        const h = img.naturalHeight || current.height || 1
        const canvas = document.createElement('canvas')
        canvas.width = w
        canvas.height = h
        canvas.getContext('2d', { willReadFrequently: true })?.drawImage(img, 0, 0, w, h)
        baseCanvasRef.current = canvas
        canvasFrameIdRef.current = current.frameId
        setImageSize({ width: w, height: h })
        setImageUrl(ownedUrl)
      } catch (error) {
        if (!alive) return
        baseCanvasRef.current = null
        canvasFrameIdRef.current = null
        setImageUrl(null)
        setImageSize({ width: 0, height: 0 })
        setErrorMessage(errorText(error))
      }
    }

    void loadFrame()
    return () => {
      alive = false
      if (ownedUrl) URL.revokeObjectURL(ownedUrl)
    }
  }, [session?.frameId, session?.sessionId])

  useEffect(() => {
    const img = imgRef.current
    if (!img || typeof ResizeObserver === 'undefined') return
    const syncSize = () => {
      setDisplaySize({ width: img.clientWidth, height: img.clientHeight })
    }
    syncSize()
    const observer = new ResizeObserver(syncSize)
    observer.observe(img)
    return () => observer.disconnect()
  }, [imageUrl, viewMode, tab])

  useEffect(() => {
    setOcrEditableText(mergeBlockLines(blocks, smartMerge))
  }, [blocks, smartMerge])

  const unifiedOptions = useMemo(
    () => buildUnifiedTranslatorOptions(config, meta.providerMeta, secretStatus),
    [config, meta.providerMeta, secretStatus],
  )
  const traditionalOptions = useMemo(
    () => unifiedOptions.filter((opt) => opt.kind === 'traditional'),
    [unifiedOptions],
  )
  const llmOptions = useMemo(
    () => unifiedOptions.filter((opt) => opt.kind === 'llm'),
    [unifiedOptions],
  )
  const activeTranslator = useMemo(() => {
    const encoded = encodeTranslatorValue(translator)
    if (unifiedOptions.some((opt) => opt.value === encoded)) return translator
    return resolveActiveTranslator(config, secretStatus, meta.providerMeta)
  }, [translator, unifiedOptions, config, secretStatus, meta.providerMeta])
  const vlmProviderId = useMemo(
    () => config.visionId ?? config.activeId ?? config.providers[0]?.id ?? '',
    [config],
  )

  async function translateGranularityBlocks(
    targetGranularity: OcrDisplayGranularity,
    sourceBlocks: readonly OcrTextBlock[],
    options?: { lang?: TargetLanguageCode; translator?: ActiveTranslator; seq?: number },
  ): Promise<void> {
    if (sourceBlocks.length === 0) return
    const runLang = options?.lang ?? targetLang
    const runTranslator = options?.translator ?? translatorRef.current
    const currentConfig = configRef.current
    if (!runTranslator) {
      throw { code: 'notFound', message: '尚未选择可用的翻译引擎，请重试加载配置或前往设置中心检查' }
    }
    const seq = options?.seq ?? ++runSeqRef.current
    const translated = await translateBlocks({
      providerId: runTranslator.id,
      blocks: sourceBlocks.map((b) => ({ id: b.id, text: b.text })),
      targetLanguage: runLang,
      ...(runTranslator.kind === 'llm' ? { systemPrompt: currentConfig.systemPrompt } : {}),
    })
    if (seq !== runSeqRef.current) return
    const byId = new Map(translated.map((item) => [item.id, item.translatedText ?? item.text]))
    const applyTranslations = (prev: OcrTextBlock[]) =>
      prev.map((block, idx) => ({
        ...block,
        translatedText:
          byId.get(block.id) ??
          translated[idx]?.translatedText ??
          translated[idx]?.text ??
          block.translatedText,
      }))
    if (targetGranularity === 'paragraph') {
      setParagraphBlocks(applyTranslations)
    } else {
      setLineBlocks(applyTranslations)
    }
  }

  async function executePipeline(override?: {
    tab?: OcrTab
    track?: OcrEngineTrack
    lang?: TargetLanguageCode
    translator?: ActiveTranslator
    granularity?: OcrDisplayGranularity
  }) {
    const currentSession = session
    if (!currentSession || imageSize.width <= 0 || imageSize.height <= 0) return

    const runTab = override?.tab ?? tab
    const runTrack = override?.track ?? engineTrack
    const runLang = override?.lang ?? targetLang
    const runTranslator = override?.translator ?? translatorRef.current
    const seq = ++runSeqRef.current

    if (runTab === 'translate' && !configLoadedRef.current) {
      setErrorMessage('翻译配置尚未就绪，请点击重试重新加载配置')
      setLoading(false)
      return
    }

    if (vlmStreamRef.current.activeRequestId) {
      const oldId = vlmStreamRef.current.activeRequestId
      const cancelled = cancelStream(vlmStreamRef.current)
      vlmStreamRef.current = cancelled
      setVlmStream(cancelled)
      void cancelTranslateStream(oldId)
    }

    setLoading(true)
    setErrorMessage(null)
    setModelMissingError(false)

    const rect = { x: 0, y: 0, width: imageSize.width, height: imageSize.height }

    try {
      if (runTab === 'translate' && runTrack === 'vlm') {
        if (!vlmProviderId) {
          throw { code: 'notFound', message: '尚未配置视觉大模型 (VLM)，请先在设置中心配置模型与 API Key' }
        }
        const requestId = createId()
        const started = beginStream(requestId)
        vlmStreamRef.current = started
        setVlmStream(started)
        setLineBlocks([])
        setParagraphBlocks([])

        const response = await translateImageWithVlm({
          frameId: currentSession.frameId,
          rect,
          mode: runTab,
          providerId: vlmProviderId,
          targetLanguage: runLang,
          systemPrompt: config.systemPrompt,
        })
        if (seq !== runSeqRef.current) return
        setLastRunMeta({ engine: response.engine || 'vlm', elapsedMs: response.elapsedMs })
        const structured = parseVlmStructuredBlocks(response, imageSize.width, imageSize.height)
        if (structured) {
          const sampled = structured.map((block) => {
            const colors =
              block.hasBox === false
                ? { bgColor: block.bgColor, fgColor: block.fgColor }
                : block.bgColor && block.fgColor && block.bgColor !== '#ffffff'
                  ? { bgColor: block.bgColor, fgColor: block.fgColor }
                  : baseCanvasRef.current
                    ? sampleBlockColors(baseCanvasRef.current, block.bounds)
                    : { bgColor: block.bgColor, fgColor: block.fgColor }
            return { ...block, bgColor: colors.bgColor, fgColor: colors.fgColor }
          })
          setLineBlocks(sampled)
          setParagraphBlocks(aggregateBlocksIntoParagraphs(sampled))
          if (!hasRenderableOverlayBoxes(sampled, imageSize.width, imageSize.height)) {
            setViewMode('split')
            notify('当前视觉模型未返回文字坐标，已自动切换为「原文·译文对比」视图')
          }
          const doneState = cancelStream(vlmStreamRef.current)
          vlmStreamRef.current = doneState
          setVlmStream(doneState)
          setLoading(false)
        } else if (response.translatedFullText || response.fullText) {
          const finalText = response.translatedFullText || response.fullText
          const finished: StreamState = {
            activeRequestId: null,
            streaming: false,
            output: finalText,
            error: null,
            errorCode: null,
          }
          vlmStreamRef.current = finished
          setVlmStream(finished)
          setViewMode('split')
          notify('当前视觉模型未返回文字坐标，已自动切换为「原文·译文对比」视图')
          setLoading(false)
        }
        return
      }

      // Offline OCR path (used for both 'ocr' tab and 'ocr_llm' translate track)
      let ocrResult: Awaited<ReturnType<typeof recognizeOcr>>
      try {
        ocrResult = await recognizeOcr({ frameId: currentSession.frameId, rect })
      } catch (error) {
        if (seq !== runSeqRef.current) return
        if (isModelNotDownloadedError(error)) {
          const profile = activeOcrProfileRef.current
          setModelMissingError(true)
          setOcrModels((prev) => ({
            ...prev,
            [profile]: { ...prev[profile], profile, state: 'not_downloaded' },
          }))
          setLoading(false)
          return
        }
        throw error
      }
      if (seq !== runSeqRef.current) return
      setLastRunMeta({ engine: ocrResult.engine || 'offline_onnx', elapsedMs: ocrResult.elapsedMs })

      const enrichRaw = (rawList: readonly import('../types/ipc').TextBlock[], prefix: string): OcrTextBlock[] =>
        rawList.map((raw, idx) => {
          const box = raw.box ?? raw.bounds
          const colors =
            raw.bgColor && raw.fgColor
              ? { bgColor: raw.bgColor, fgColor: raw.fgColor }
              : baseCanvasRef.current
                ? sampleBlockColors(baseCanvasRef.current, box)
                : { bgColor: '#ffffff', fgColor: '#1a1a1a' }
          return {
            id: raw.id || `${prefix}-${idx + 1}`,
            text: raw.text,
            translatedText: raw.translatedText ?? '',
            bounds: box,
            confidence: raw.confidence,
            bgColor: colors.bgColor,
            fgColor: colors.fgColor,
          }
        })

      const enrichedLines = enrichRaw(ocrResult.blocks, 'ocr')
      const enrichedParagraphs: OcrTextBlock[] =
        ocrResult.paragraphs && ocrResult.paragraphs.length > 0
          ? enrichRaw(ocrResult.paragraphs, 'para')
          : aggregateBlocksIntoParagraphs(enrichedLines).map((para) => {
              if (!baseCanvasRef.current || para.hasBox === false) return para
              const sampled = sampleBlockColors(baseCanvasRef.current, para.bounds)
              return { ...para, bgColor: sampled.bgColor, fgColor: sampled.fgColor }
            })

      lineBlocksRef.current = enrichedLines
      paragraphBlocksRef.current = enrichedParagraphs
      setLineBlocks(enrichedLines)
      setParagraphBlocks(enrichedParagraphs)

      // Read the latest granularity ref AFTER OCR resolves so mid-OCR toggles translate the active view
      const effectiveGranularity = override?.granularity ?? granularityRef.current
      const activeList = resolveBlocksForGranularity(enrichedLines, enrichedParagraphs, effectiveGranularity)
      if (runTab === 'ocr' || activeList.length === 0) {
        setLoading(false)
        return
      }

      await translateGranularityBlocks(effectiveGranularity, activeList, {
        lang: runLang,
        translator: runTranslator ?? undefined,
        seq,
      })
      if (seq === runSeqRef.current) setLoading(false)
    } catch (error) {
      if (seq !== runSeqRef.current) return
      if (vlmStreamRef.current.activeRequestId) {
        const failed = failStream(
          vlmStreamRef.current,
          vlmStreamRef.current.activeRequestId,
          errorText(error),
          extractErrorCode(error),
        )
        vlmStreamRef.current = failed
        setVlmStream(failed)
      }
      setErrorMessage(errorText(error))
      setLoading(false)
    }
  }

  // Trigger pipeline only after config_get succeeded (or on pure OCR tab) and the current frame canvas has decoded.
  // Include activeOcrProfile so switching between two already-ready profiles triggers fresh recognition.
  useEffect(() => {
    if (!imageUrl || imageSize.width <= 0 || imageSize.height <= 0) return
    if (!session || canvasFrameIdRef.current !== session.frameId) return
    if (tab === 'translate' && configState !== 'ready') return
    void executePipeline()
  }, [configState, tab, imageUrl, imageSize.width, imageSize.height, session?.frameId, activeOcrProfile, modelInfo.state === 'ready'])

  async function handleDownloadModel() {
    const profile = activeOcrProfileRef.current
    const opSeq = ++modelOpSeqRef.current[profile]
    autoRunAfterDownloadRef.current = true
    setOcrModels((prev) => ({
      ...prev,
      [profile]: { ...prev[profile], profile, state: 'downloading', progress: 0, error: null },
    }))
    try {
      await startOcrModelDownload(profile)
    } catch (error) {
      if (modelOpSeqRef.current[profile] !== opSeq) return
      autoRunAfterDownloadRef.current = false
      setOcrModels((prev) => ({
        ...prev,
        [profile]: { ...prev[profile], profile, state: 'failed', error: errorText(error) },
      }))
      notify(errorText(error))
    }
  }

  async function handleCancelDownload() {
    const profile = activeOcrProfileRef.current
    const opSeq = ++modelOpSeqRef.current[profile]
    autoRunAfterDownloadRef.current = false
    try {
      await cancelOcrModelDownload(profile)
      if (modelOpSeqRef.current[profile] !== opSeq) return
      setOcrModels((prev) => ({
        ...prev,
        [profile]: { ...prev[profile], profile, state: 'not_downloaded', progress: 0, error: null },
      }))
      notify('已取消下载')
    } catch (error) {
      if (modelOpSeqRef.current[profile] !== opSeq) return
      notify(errorText(error))
    }
  }

  async function handleGranularityChange(next: OcrDisplayGranularity) {
    if (next === granularityRef.current) return
    granularityRef.current = next
    setGranularity(next)
    setActiveBlockId(null)
    setHoverTip(null)
    if (tab !== 'translate' || engineTrack !== 'ocr_llm' || !configLoadedRef.current) return
    const targetList = resolveBlocksForGranularity(lineBlocksRef.current, paragraphBlocksRef.current, next)
    if (targetList.length === 0) return
    const needsTranslation = targetList.some((b) => !b.translatedText.trim())
    if (!needsTranslation) return
    const seq = ++runSeqRef.current
    setLoading(true)
    setErrorMessage(null)
    try {
      await translateGranularityBlocks(next, targetList, { seq })
      if (seq === runSeqRef.current) setLoading(false)
    } catch (error) {
      if (seq !== runSeqRef.current) return
      setErrorMessage(errorText(error))
      setLoading(false)
    }
  }

  function handleSwitchToVlm() {
    setEngineTrack('vlm')
    setTab('translate')
    setModelMissingError(false)
    void executePipeline({ tab: 'translate', track: 'vlm' })
  }

  function handleTabChange(nextTab: OcrTab) {
    setTab(nextTab)
    if (nextTab === 'translate' && blocks.length > 0 && blocks.every((b) => !b.translatedText)) {
      void executePipeline({ tab: 'translate' })
    } else if (nextTab === 'ocr' && blocks.length === 0) {
      void executePipeline({ tab: 'ocr' })
    }
  }

  function handleTrackChange(nextTrack: OcrEngineTrack) {
    setEngineTrack(nextTrack)
    setModelMissingError(false)
    void executePipeline({ track: nextTrack })
  }

  function handleTargetLangChange(nextLang: TargetLanguageCode) {
    setTargetLang(nextLang)
    setLineBlocks((prev) => prev.map((b) => ({ ...b, translatedText: '' })))
    setParagraphBlocks((prev) => prev.map((b) => ({ ...b, translatedText: '' })))
    if (tab === 'translate') {
      void executePipeline({ lang: nextLang })
    }
  }

  async function handleTranslatorSwitch(next: ActiveTranslator, rerun = true) {
    userSwitchSeqRef.current += 1
    translatorRef.current = next
    setTranslator(next)
    const currentConfig = configRef.current
    const nextEngines =
      next.kind === 'traditional'
        ? mergeTraditionalEngines(currentConfig.engines).map((item) =>
            item.id === next.id ? { ...item, enabled: true } : item,
          )
        : currentConfig.engines
    const nextConfig: AppConfig = {
      ...currentConfig,
      engines: nextEngines,
      activeTranslator: next,
      ...(next.kind === 'llm' ? { activeId: next.id } : {}),
    }
    configRef.current = nextConfig
    setConfig(nextConfig)
    if (configLoadedRef.current) {
      const saveTask = saveConfig(nextConfig)
        .then(() => {
          lastDiskActiveKeyRef.current = encodeTranslatorValue(next)
        })
        .catch(() => {})
        .finally(() => {
          if (saveConfigPromiseRef.current === saveTask) {
            saveConfigPromiseRef.current = null
          }
        })
      saveConfigPromiseRef.current = saveTask
    }
    if (rerun && tab === 'translate' && engineTrack === 'ocr_llm' && configLoadedRef.current) {
      setLineBlocks((prev) => prev.map((b) => ({ ...b, translatedText: '' })))
      setParagraphBlocks((prev) => prev.map((b) => ({ ...b, translatedText: '' })))
      void executePipeline({ translator: next })
    }
  }

  // Anchor each paragraph to the source coordinates. Only move a later block
  // down when a longer translation in the same column would cover it.
  useLayoutEffect(() => {
    const sheet = comparisonRef.current
    if (!sheet || !displaySize.width) return
    const positioned: { left: number; right: number; bottom: number }[] = []
    const fields = Array.from(sheet.querySelectorAll<HTMLTextAreaElement>('.ocr-comparison-text'))
    if (!CSS.supports('field-sizing', 'content')) {
      for (const field of fields) field.style.height = 'auto'
      const heights = fields.map(field => field.scrollHeight)
      fields.forEach((field, index) => { field.style.height = heights[index] + 'px' })
    }
    const entries = fields
      .map(node => ({ node, left: node.offsetLeft, right: node.offsetLeft + node.offsetWidth,
        top: Number(node.dataset.y), height: node.offsetHeight }))
      .sort((a, b) => a.top - b.top)
    let bottom = 0
    for (const entry of entries) {
      let y = entry.top
      for (const other of positioned) {
        if (entry.left < other.right && entry.right > other.left) y = Math.max(y, other.bottom + 8)
      }
      entry.node.style.top = y + 'px'
      positioned.push({ ...entry, bottom: y + entry.height })
      bottom = Math.max(bottom, y + entry.height)
    }
    sheet.style.minHeight = Math.max(displaySize.height, bottom + 12) + 'px'
  }, [blocks, displaySize, viewMode, tab, imageUrl])

  async function handleCopyAll() {
    const text =
      tab === 'ocr'
        ? ocrEditableText
        : blocks.some((b) => b.translatedText.trim())
          ? mergeBlockLines(
              blocks.map((b) => ({ text: b.translatedText, bounds: b.bounds })),
              smartMerge,
            )
          : vlmStream.output
    if (!text.trim()) {
      notify('当前没有可复制的内容')
      return
    }
    try {
      await navigator.clipboard.writeText(text)
      notify(tab === 'ocr' ? '已复制识别文字' : '已复制全部译文')
    } catch {
      notify('复制失败')
    }
  }

  function isExportTranslationIncomplete(): boolean {
    if (loading) return true
    if (tab !== 'translate') return false
    const boxed = blocks.filter((b) => b.hasBox !== false && b.bounds.width > 0 && b.bounds.height > 0)
    return boxed.length > 0 && boxed.some((b) => !b.translatedText.trim())
  }

  async function handlePinOverlay() {
    if (!session || !baseCanvasRef.current || busyAction) return
    if (isExportTranslationIncomplete()) {
      notify('译文尚未生成完成，请等待翻译完成后再贴图')
      return
    }
    const targetFrameId = session.frameId
    if (canvasFrameIdRef.current !== targetFrameId || imageSize.width <= 0 || imageSize.height <= 0) {
      notify('画面正在更新，请稍后再试')
      return
    }
    setBusyAction(true)
    try {
      const png = await exportOverlayPng(baseCanvasRef.current, imageSize.width, imageSize.height, blocks)
      if (activeFrameIdRef.current !== targetFrameId) return
      if (!isTauri() || targetFrameId === 'demo-ocr') {
        notify('浏览器预览：已生成原图覆写 PNG（桌面端将钉在屏幕上）')
        return
      }
      await call('pin_create', {
        frameId: targetFrameId,
        region: { x: 0, y: 0, width: imageSize.width, height: imageSize.height },
        pngBytes: Array.from(png),
        ...(typeof session.x === 'number' && typeof session.y === 'number'
          ? { x: session.x, y: session.y }
          : {}),
      })
      notify('已将翻译覆写图钉在屏幕上')
    } catch (error) {
      notify(errorText(error))
    } finally {
      setBusyAction(false)
    }
  }

  async function handleSaveOverlay() {
    if (!session || !baseCanvasRef.current || busyAction) return
    if (isExportTranslationIncomplete()) {
      notify('译文尚未生成完成，请等待翻译完成后再保存')
      return
    }
    const targetFrameId = session.frameId
    if (canvasFrameIdRef.current !== targetFrameId || imageSize.width <= 0 || imageSize.height <= 0) {
      notify('画面正在更新，请稍后再试')
      return
    }
    setBusyAction(true)
    try {
      const png = await exportOverlayPng(baseCanvasRef.current, imageSize.width, imageSize.height, blocks)
      if (activeFrameIdRef.current !== targetFrameId) return
      if (!isTauri() || targetFrameId === 'demo-ocr') {
        downloadPng(png, 'SnapInk_Translated.png')
        notify('浏览器预览：已下载合成图片')
        return
      }
      const savedPath = await call('capture_save_file', {
        selection: {
          frameId: targetFrameId,
          region: { x: 0, y: 0, width: imageSize.width, height: imageSize.height },
        },
        format: 'png',
        pngBytes: Array.from(png),
      })
      notify(`已保存 ${savedPath}`)
    } catch (error) {
      notify(errorText(error))
    } finally {
      setBusyAction(false)
    }
  }

  function openSettingsGuide() {
    if (!isTauri()) {
      location.hash = '#settings'
      return
    }
    notify('请从系统托盘打开「设置」→「翻译引擎」配置密钥')
  }

  const activeTranslatorDisplay = useMemo(
    () => getTranslatorDisplayName(activeTranslator, config, meta.providerMeta),
    [activeTranslator, config, meta.providerMeta],
  )

  const showModelGuide =
    (tab === 'ocr' || engineTrack === 'ocr_llm') &&
    (modelMissingError || isModelMissing(modelInfo.state) || modelInfo.state === 'downloading')

  const errorNeedsModelConfig = Boolean(
    errorMessage && /api\s*key|密钥|凭据|未配置|unauthorized|401|403|视觉大模型|文本翻译模型|provider|网络|连接|超时/i.test(errorMessage),
  )

  const scaleX = imageSize.width > 0 && displaySize.width > 0 ? displaySize.width / imageSize.width : 1
  const scaleY = imageSize.height > 0 && displaySize.height > 0 ? displaySize.height / imageSize.height : 1

  const renderImageStage = (mode: 'overlay' | 'boxes') => (
    <section className="ocr-stage-pane glass">
      <div className="ocr-stage-scroll">
        {imageUrl ? (
          <div className="ocr-image-frame">
            <img
              ref={imgRef}
              src={imageUrl}
              alt="截屏画面"
              draggable={false}
              onLoad={(event) => {
                const img = event.currentTarget
                setDisplaySize({ width: img.clientWidth, height: img.clientHeight })
              }}
            />
            {imageSize.width > 0 && imageSize.height > 0 && (
              <div className="ocr-box-layer">
                {blocks.map((block) => {
                  const left = `${(block.bounds.x / imageSize.width) * 100}%`
                  const top = `${(block.bounds.y / imageSize.height) * 100}%`
                  const width = `${(block.bounds.width / imageSize.width) * 100}%`
                  const height = `${(block.bounds.height / imageSize.height) * 100}%`
                  const isActive = activeBlockId === block.id

                  if (block.hasBox === false) return null
                  if (mode === 'overlay' && block.translatedText.trim()) {
                    const boxW = block.bounds.width * scaleX
                    const boxH = block.bounds.height * scaleY
                    const layout = computeOverlayFontSize(block.translatedText, boxW, boxH)
                    return (
                      <div
                        key={block.id}
                        className={`ocr-overlay-box${granularity === 'paragraph' ? ' is-paragraph' : ''}${isActive ? ' is-active' : ''}`}
                        style={{
                          left,
                          top,
                          width,
                          minHeight: height,
                          background: block.bgColor,
                          color: block.fgColor,
                          fontSize: `${layout.fontSize}px`,
                          lineHeight: `${layout.lineHeight}px`,
                        }}
                        onMouseEnter={(event) => {
                          setActiveBlockId(block.id)
                          setHoverTip({ text: block.text, x: event.clientX + 14, y: event.clientY + 14 })
                        }}
                        onMouseMove={(event) => {
                          setHoverTip({ text: block.text, x: event.clientX + 14, y: event.clientY + 14 })
                        }}
                        onMouseLeave={() => {
                          setActiveBlockId(null)
                          setHoverTip(null)
                        }}
                        onClick={() => void navigator.clipboard.writeText(block.translatedText).then(() => notify('已复制该段译文')).catch(() => {})}
                      >
                        {layout.lines.map((line, i) => (
                          <span key={i}>{line}</span>
                        ))}
                      </div>
                    )
                  }

                  return (
                    <div
                      key={block.id}
                      className={`ocr-detect-box${isActive ? ' is-active' : ''}`}
                      style={{ left, top, width, height }}
                      title={block.text}
                      onMouseEnter={() => setActiveBlockId(block.id)}
                      onMouseLeave={() => setActiveBlockId(null)}
                      onClick={() => setActiveBlockId(block.id)}
                    />
                  )
                })}
              </div>
            )}
          </div>
        ) : (
          <div className="translate-placeholder">正在载入截屏图像…</div>
        )}
      </div>
    </section>
  )

  return (
    <div className="ocr-root">
      <header className="ocr-topbar glass">
        <div className="ocr-bar-group">
          <div className="segmented" role="tablist" aria-label="功能模式">
            <button
              type="button"
              role="tab"
              aria-pressed={tab === 'translate'}
              onClick={() => handleTabChange('translate')}
            >
              <ToolIcon name="translate" />
              <span>截屏翻译</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-pressed={tab === 'ocr'}
              onClick={() => handleTabChange('ocr')}
            >
              <ToolIcon name="ocr" />
              <span>截屏识字</span>
            </button>
          </div>

          <div className="segmented" role="group" aria-label="排版粒度">
            <button
              type="button"
              aria-pressed={granularity === 'paragraph'}
              title="按段落智能合并矩形，整段多行自动折行并统一自适应字号"
              onClick={() => void handleGranularityChange('paragraph')}
            >
              <span>段落聚合</span>
            </button>
            <button
              type="button"
              aria-pressed={granularity === 'line'}
              title="按识别到的原始单行逐行展示与覆写"
              onClick={() => void handleGranularityChange('line')}
            >
              <span>逐行</span>
            </button>
          </div>

          {tab === 'translate' && (
            <>
              <div className="segmented" role="group" aria-label="翻译视图切换">
                <button
                  type="button"
                  aria-pressed={viewMode === 'overlay'}
                  onClick={() => setViewMode('overlay')}
                >
                  <ToolIcon name="layers" />
                  <span>原图覆写</span>
                </button>
                <button
                  type="button"
                  aria-pressed={viewMode === 'split'}
                  onClick={() => setViewMode('split')}
                >
                  <ToolIcon name="columns" />
                  <span>原文·译文对比</span>
                </button>
              </div>

              <div className="segmented" role="group" aria-label="翻译引擎双轨">
                <button
                  type="button"
                  aria-pressed={engineTrack === 'ocr_llm'}
                  onClick={() => handleTrackChange('ocr_llm')}
                >
                  <span>离线 OCR + 翻译</span>
                </button>
                <button
                  type="button"
                  aria-pressed={engineTrack === 'vlm'}
                  onClick={() => handleTrackChange('vlm')}
                >
                  <span>视觉模型 VLM</span>
                </button>
              </div>

              {engineTrack === 'ocr_llm' && (
                <select
                  className="model-select"
                  aria-label="翻译引擎"
                  title={`当前引擎：${activeTranslatorDisplay.label}（${activeTranslatorDisplay.kindTag}）`}
                  value={encodeTranslatorValue(activeTranslator)}
                  onChange={(event) => {
                    const parsed = decodeTranslatorValue(event.target.value)
                    if (parsed) void handleTranslatorSwitch(parsed)
                  }}
                >
                  {traditionalOptions.length > 0 && (
                    <optgroup label="极速机翻">
                      {traditionalOptions.map((opt) => (
                        <option key={opt.value} value={opt.value}>{opt.label}</option>
                      ))}
                    </optgroup>
                  )}
                  {llmOptions.length > 0 && (
                    <optgroup label="大模型">
                      {llmOptions.map((opt) => (
                        <option key={opt.value} value={opt.value}>{opt.label}</option>
                      ))}
                    </optgroup>
                  )}
                </select>
              )}

              <select
                className="lang-select"
                aria-label="目标语种"
                value={targetLang}
                onChange={(event) => handleTargetLangChange(event.target.value as TargetLanguageCode)}
              >
                {TARGET_LANGUAGES.map((lang) => (
                  <option key={lang.code} value={lang.code}>{lang.label}</option>
                ))}
              </select>
            </>
          )}
        </div>

        <div className="ocr-bar-group">
          {lastRunMeta && (
            <span className="badge muted">
              {lastRunMeta.engine === 'vlm' ? 'VLM' : OCR_PROFILE_META[activeOcrProfile].version} · {lastRunMeta.elapsedMs} ms
            </span>
          )}
          <button
            type="button"
            className="btn"
            disabled={loading}
            onClick={() => void executePipeline()}
          >
            <ToolIcon name="refresh" />
            <span>{loading ? '处理中…' : '重新执行'}</span>
          </button>
          <button
            type="button"
            className="btn"
            disabled={busyAction || loading || !imageUrl}
            onClick={() => void handlePinOverlay()}
          >
            <ToolIcon name="pin" />
            <span>贴图</span>
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => void handleCopyAll()}
          >
            <ToolIcon name="copy" />
            <span>复制全部</span>
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={busyAction || loading || !imageUrl}
            onClick={() => void handleSaveOverlay()}
          >
            <ToolIcon name="save" />
            <span>保存图片</span>
          </button>
        </div>
      </header>

      <main className="ocr-main">
        {errorMessage && (
          <div className="alert-banner" role="alert">
            <span className="alert-banner-main">
              <ToolIcon name="alert" />
              <span>{errorMessage}</span>
            </span>
            <span className="alert-banner-actions">
              {errorNeedsModelConfig &&
                tab === 'translate' &&
                !(engineTrack === 'ocr_llm' && activeTranslator.kind === 'traditional' && activeTranslator.id === 'bing') && (
                  <button
                    type="button"
                    className="btn primary"
                    onClick={() => {
                      setErrorMessage(null)
                      setEngineTrack('ocr_llm')
                      const bing: ActiveTranslator = { kind: 'traditional', id: 'bing' }
                      void handleTranslatorSwitch(bing, false)
                      void executePipeline({ tab: 'translate', track: 'ocr_llm', translator: bing })
                    }}
                  >
                    <ToolIcon name="bolt" />
                    <span>切至免 Key Bing 翻译</span>
                  </button>
                )}
              {errorNeedsModelConfig && (
                <button type="button" className="btn" onClick={openSettingsGuide}>
                  <ToolIcon name="settings" />
                  <span>配置引擎与密钥</span>
                </button>
              )}
              {tab === 'translate' && (
                <button
                  type="button"
                  className="btn"
                  onClick={() => {
                    setErrorMessage(null)
                    setTab('ocr')
                    setEngineTrack('ocr_llm')
                    void executePipeline({ tab: 'ocr', track: 'ocr_llm' })
                  }}
                >
                  <ToolIcon name="ocr" />
                  <span>切到离线识字</span>
                </button>
              )}
              <button
                type="button"
                className="btn ghost"
                onClick={() => {
                  if (configState === 'error') {
                    setErrorMessage(null)
                    void refreshConfigAndSecrets({ blockPipelineUntilReady: true })
                    return
                  }
                  void executePipeline()
                }}
              >
                重试
              </button>
            </span>
          </div>
        )}

        {showModelGuide ? (
          <div className="ocr-split">
            {renderImageStage('boxes')}
            <section className="ocr-panel glass">
              <div className="ocr-guide-card">
                <span className="badge accent">
                  离线 OCR · {OCR_PROFILE_META[activeOcrProfile].label}
                </span>
                <h3>当前档位离线 OCR 模型尚未下载</h3>
                <p>
                  {OCR_PROFILE_META[activeOcrProfile].description} 首次使用需下载{OCR_PROFILE_META[activeOcrProfile].approxSize}权重文件，完全离线运行且空闲后自动释放内存。
                </p>

                {modelInfo.state === 'downloading' ? (
                  <>
                    <div className="progress-track">
                      <div
                        className="progress-fill"
                        style={{ width: `${Math.round(modelInfo.progress * 100)}%` }}
                      />
                    </div>
                    <div className="ocr-progress-meta">
                      <span>正在下载离线 OCR 模型… {Math.round(modelInfo.progress * 100)}%</span>
                      <span>
                        {modelInfo.downloadedBytes
                          ? `${formatBytes(modelInfo.downloadedBytes)} / ${formatBytes(modelInfo.totalBytes)}`
                          : ''}
                      </span>
                    </div>
                    <div className="action-row">
                      <button type="button" className="btn danger" onClick={() => void handleCancelDownload()}>
                        <ToolIcon name="stop" />
                        <span>取消下载</span>
                      </button>
                      <button type="button" className="btn" onClick={handleSwitchToVlm}>
                        <ToolIcon name="sparkles" />
                        <span>立即改用视觉大模型 (VLM)</span>
                      </button>
                    </div>
                  </>
                ) : (
                  <div className="action-row">
                    <button type="button" className="btn primary" onClick={() => void handleDownloadModel()}>
                      <ToolIcon name="download" />
                      <span>一键下载离线 OCR 模型</span>
                    </button>
                    <button type="button" className="btn" onClick={handleSwitchToVlm}>
                      <ToolIcon name="sparkles" />
                      <span>立即改用视觉大模型 (VLM)</span>
                    </button>
                  </div>
                )}
              </div>
            </section>
          </div>
        ) : tab === 'translate' && viewMode === 'overlay' ? (
          engineTrack === 'vlm' && blocks.length === 0 && (vlmStream.streaming || vlmStream.output || vlmStream.error) ? (
            <div className="ocr-split">
              {renderImageStage('boxes')}
              <section className="ocr-panel glass">
                <div className="ocr-panel-head">
                  <div className="ocr-panel-title">
                    <ToolIcon name="sparkles" />
                    <span>视觉大模型 (VLM) 实时翻译</span>
                  </div>
                </div>
                <div className="translate-output-scroll">
                  {vlmStream.error ? (
                    <div className="alert-banner">{vlmStream.error}</div>
                  ) : (
                    <>
                      {vlmStream.output || '正在解析图像并生成译文…'}
                      {vlmStream.streaming && <span className="stream-caret" aria-hidden="true" />}
                    </>
                  )}
                </div>
              </section>
            </div>
          ) : (
            renderImageStage('overlay')
          )
        ) : tab === 'translate' ? (
          <section className="ocr-comparison glass">
            <div className="ocr-comparison-page" style={{ width: imageSize.width || '100%' }}>
              {imageUrl && <img ref={imgRef} src={imageUrl} alt="截屏画面" draggable={false} />}
              <div className="ocr-comparison-sheet" ref={comparisonRef} aria-label="译文">
                {!blocks.length && (vlmStream.output || vlmStream.error || (loading ? '正在识别并翻译…' : '未检测到文字块'))}
                {blocks.map(block => {
                  const anchored = block.hasBox !== false && imageSize.width > 0
                  const x = anchored ? Math.min(95, block.bounds.x * 100 / imageSize.width) : 2
                  const width = anchored ? Math.min(100 - x, Math.max(8, block.bounds.width * 100 / imageSize.width)) : 96
                  return (
                    <textarea key={block.id} className="ocr-comparison-text" rows={1}
                      aria-label={block.text} title={block.text}
                      data-y={anchored ? block.bounds.y * scaleY : 0}
                      style={{ left: x + '%', width: width + '%',
                        fontSize: block.bounds.height > 48 ? 16 : Math.max(15, Math.min(23, block.bounds.height * scaleY * 0.64)) }}
                      value={block.translatedText}
                      placeholder={loading ? '翻译中…' : '可编辑译文'}
                      onChange={event => {
                        const translatedText = event.currentTarget.value
                        const update = (prev: OcrTextBlock[]) => prev.map(item =>
                          item.id === block.id ? { ...item, translatedText } : item)
                        if (granularity === 'paragraph') setParagraphBlocks(update)
                        else setLineBlocks(update)
                      }} />
                  )
                })}
              </div>
              <label className="ocr-merge-toggle">
                <input type="checkbox" checked={smartMerge} onChange={e => setSmartMerge(e.target.checked)} />
                复制时智能合并换行
              </label>
            </div>
          </section>
        ) : (
          <div className="ocr-split">
            {renderImageStage('boxes')}
            <section className="ocr-panel glass">
              <div className="ocr-panel-head">
                <div className="ocr-panel-title">
                  <span>截屏识字结果 ({blocks.length} 块)</span>
                </div>
                <div className="ocr-bar-group">
                  <label className="ocr-merge-toggle">
                    <input
                      type="checkbox"
                      checked={smartMerge}
                      onChange={(event) => setSmartMerge(event.target.checked)}
                    />
                    <span>智能合并换行</span>
                  </label>
                  <button
                    type="button"
                    className="btn primary"
                    onClick={() => {
                      setTab('translate')
                      void executePipeline({ tab: 'translate' })
                    }}
                  >
                    <ToolIcon name="translate" />
                    <span>转去翻译</span>
                  </button>
                </div>
              </div>

              <textarea
                className="ocr-full-editor"
                value={ocrEditableText}
                placeholder={loading ? '正在离线识别文字…' : '识别结果将在此呈现，可直接编辑复制'}
                onChange={(event) => setOcrEditableText(event.target.value)}
              />

              {blocks.length > 0 && (
                <div className="ocr-block-chips">
                  {blocks.map((block, index) => (
                    <button
                      key={block.id}
                      type="button"
                      className={`ocr-block-chip${activeBlockId === block.id ? ' is-active' : ''}`}
                      onMouseEnter={() => setActiveBlockId(block.id)}
                      onMouseLeave={() => setActiveBlockId(null)}
                      onClick={() =>
                        void navigator.clipboard
                          .writeText(block.text)
                          .then(() => notify(`已复制第 ${index + 1} 块`))
                          .catch(() => {})
                      }
                    >
                      <span className="ocr-block-chip-text">
                        #{index + 1} {block.text}
                      </span>
                      <span className="field-hint">{Math.round(block.confidence * 100)}%</span>
                    </button>
                  ))}
                </div>
              )}
            </section>
          </div>
        )}
      </main>

      {hoverTip && (
        <div
          className="overlay-source-tip glass"
          style={{
            left: Math.min(hoverTip.x, Math.max(8, window.innerWidth - 356)),
            top: Math.min(hoverTip.y, Math.max(8, window.innerHeight - 96)),
          }}
        >
          <small>原文对照（点击块复制译文）</small>
          <div>{hoverTip.text}</div>
        </div>
      )}

      {toast && <div className="toast glass">{toast}</div>}
    </div>
  )
}
