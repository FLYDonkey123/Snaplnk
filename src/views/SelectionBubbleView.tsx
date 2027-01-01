import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ToolIcon } from '../components/icons'
import { createId } from '../engine/annotationEngine'
import {
  acceptBubbleSession,
  createInitialBubbleState,
  invalidateBubbleSession,
  isCurrentBubbleSession,
  mergeBubbleTranslatorConfig,
  type BubbleSessionGuardState,
} from '../engine/bubbleSession'
import {
  buildUnifiedTranslatorOptions,
  decodeTranslatorValue,
  DEFAULT_ACTIVE_TRANSLATOR,
  DEFAULT_CONFIG,
  encodeTranslatorValue,
  getTranslatorDisplayName,
  readExtendedMeta,
  resolveActiveTranslator,
  TRADITIONAL_ENGINE_PRESETS,
  type ActiveTranslator,
  type AppConfig,
  type ExtendedConfigMeta,
} from '../engine/configModel'
import {
  applyStreamChunk,
  beginStream,
  extractErrorCode,
  failStream,
  languageLabel,
  normalizeTargetLanguage,
  TARGET_LANGUAGES,
  type TargetLanguageCode,
} from '../engine/translateSession'
import {
  closeBubble,
  expandBubbleToTranslate,
  getBubbleSession,
  subscribeBubbleSession,
} from '../ipc/bubble'
import { errorText } from '../ipc/client'
import { watchBubbleOpacity, getSettings, getConfig, hasSecret, saveConfig } from '../ipc/config'
import {
  cancelTranslateStream,
  startTranslateStream,
  subscribeTranslationChunks,
} from '../ipc/translate'
import type { BubbleSession } from '../types/ipc'

export function SelectionBubbleView() {
  const [opacity, setOpacity] = useState(100)
  useEffect(() => watchBubbleOpacity(setOpacity), [])
  const [config, setConfig] = useState<AppConfig>(() => structuredClone(DEFAULT_CONFIG))
  const [meta, setMeta] = useState<ExtendedConfigMeta>(() => readExtendedMeta())
  const [secretStatus, setSecretStatus] = useState<Record<string, boolean>>({})
  const [translator, setTranslator] = useState<ActiveTranslator>(() => ({ ...DEFAULT_ACTIVE_TRANSLATOR }))
  const [targetLang, setTargetLang] = useState<TargetLanguageCode>('zh-CN')
  const [selectionKey, setSelectionKey] = useState("划词快捷键")
  const [bubble, setBubble] = useState<BubbleSessionGuardState>(createInitialBubbleState)
  const [toast, setToast] = useState<string | null>(null)

  const aliveRef = useRef(true)
  const bubbleRef = useRef<BubbleSessionGuardState>(bubble)
  bubbleRef.current = bubble
  const configRef = useRef<AppConfig>(config)
  configRef.current = config
  const translatorRef = useRef<ActiveTranslator>(translator)
  translatorRef.current = translator
  const targetLangRef = useRef<TargetLanguageCode>(targetLang)
  targetLangRef.current = targetLang
  const configLoadedRef = useRef(false)
  const configReadyPromiseRef = useRef<Promise<void> | null>(null)
  const engineSaveSeqRef = useRef(0)
  const toastTimerRef = useRef<number | null>(null)

  const notify = useCallback((message: string) => {
    setToast(message)
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current)
    toastTimerRef.current = window.setTimeout(() => {
      setToast((current) => (current === message ? null : current))
      toastTimerRef.current = null
    }, 1800)
  }, [])

  const runTranslation = useCallback(
    async (
      sessionId: string,
      sessionSeq: number,
      rawText: string,
      override?: { translator?: ActiveTranslator; targetLang?: TargetLanguageCode },
    ) => {
      const text = rawText.trim()
      if (!text) return

      if (!configLoadedRef.current && configReadyPromiseRef.current) {
        try {
          await configReadyPromiseRef.current
        } catch {
          // Proceed with resolved fallback
        }
      }
      if (!aliveRef.current || !isCurrentBubbleSession(bubbleRef.current, sessionId, sessionSeq)) {
        return
      }

      const activeEngine = override?.translator ?? translatorRef.current
      const activeLang = override?.targetLang ?? targetLangRef.current
      const currentConfig = configRef.current

      const prevRequestId = bubbleRef.current.stream.activeRequestId
      const requestId = createId()
      const nextStream = beginStream(requestId)
      const updated: BubbleSessionGuardState = {
        ...bubbleRef.current,
        stream: nextStream,
      }
      bubbleRef.current = updated
      setBubble(updated)

      if (prevRequestId) {
        void cancelTranslateStream(prevRequestId)
      }

      try {
        await startTranslateStream({
          requestId,
          providerId: activeEngine.id,
          ...(activeEngine.kind === 'traditional' ? { engineId: activeEngine.id } : {}),
          text,
          targetLanguage: activeLang,
          ...(activeEngine.kind === 'llm' ? { systemPrompt: currentConfig.systemPrompt } : {}),
        })
      } catch (error) {
        if (!aliveRef.current || !isCurrentBubbleSession(bubbleRef.current, sessionId, sessionSeq)) {
          return
        }
        if (bubbleRef.current.stream.activeRequestId !== requestId) return
        const failed = failStream(
          bubbleRef.current.stream,
          requestId,
          errorText(error),
          extractErrorCode(error),
        )
        const nextState = { ...bubbleRef.current, stream: failed }
        bubbleRef.current = nextState
        setBubble(nextState)
      }
    },
    [],
  )

  const handleIncomingSession = useCallback(
    (incoming: BubbleSession | null | undefined, options?: { source: 'push' | 'pull'; pullStartPushSeq?: number }) => {
      const result = acceptBubbleSession(bubbleRef.current, incoming, options)
      if (!result.accepted) {
        if (result.state !== bubbleRef.current) {
          bubbleRef.current = result.state
          setBubble(result.state)
        }
        return
      }
      if (result.cancelledRequestId) {
        void cancelTranslateStream(result.cancelledRequestId)
      }
      bubbleRef.current = result.state
      setBubble(result.state)
      void getSettings().then(s => setSelectionKey(s.shortcuts.find(k => k.action === 'selectionTranslate')?.accelerator || '划词快捷键')).catch(() => {})
      if (result.state.sessionId && result.state.sourceText.trim()) {
        void runTranslation(result.state.sessionId, result.state.sessionSeq, result.state.sourceText)
      }
    },
    [runTranslation],
  )

  const handleClose = useCallback(async () => {
    // Immediately invalidate sessionSeq before closing so late-resolving config cannot fire translation
    const { state: invalidated, cancelledRequestId } = invalidateBubbleSession(bubbleRef.current)
    bubbleRef.current = invalidated
    setBubble(invalidated)
    if (cancelledRequestId) {
      void cancelTranslateStream(cancelledRequestId)
    }
    try {
      await closeBubble()
    } catch (error) {
      notify(errorText(error))
    }
  }, [notify])

  useEffect(() => {
    aliveRef.current = true

    const loadConfig = async () => {
      try {
        const loaded = await getConfig()
        if (!aliveRef.current) return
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
        if (!aliveRef.current) return
        const secrets = Object.fromEntries(entries)
        const resolved = resolveActiveTranslator(loaded, secrets, nextMeta.providerMeta)
        const resolvedLang = normalizeTargetLanguage(loaded.targetLanguage)

        configLoadedRef.current = true
        configRef.current = loaded
        translatorRef.current = resolved
        targetLangRef.current = resolvedLang
        setConfig(loaded)
        setMeta(nextMeta)
        setSecretStatus(secrets)
        setTranslator(resolved)
        setTargetLang(resolvedLang)
      } catch {
        configLoadedRef.current = true
      }
    }

    configReadyPromiseRef.current = loadConfig()

    // Subscribe FIRST, then pull active session with pushSeq guard to drop stale pulls
    const offSession = subscribeBubbleSession((incoming) => {
      if (!aliveRef.current) return
      handleIncomingSession(incoming, { source: 'push' })
    })

    const offChunks = subscribeTranslationChunks((chunk) => {
      if (!aliveRef.current) return
      const nextStream = applyStreamChunk(bubbleRef.current.stream, chunk)
      if (nextStream === bubbleRef.current.stream) return
      const nextState = { ...bubbleRef.current, stream: nextStream }
      bubbleRef.current = nextState
      setBubble(nextState)
    })

    const pullStartPushSeq = bubbleRef.current.pushSeq
    void getBubbleSession().then((pulled) => {
      if (!aliveRef.current || !pulled) return
      handleIncomingSession(pulled, { source: 'pull', pullStartPushSeq })
    })

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        void handleClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)

    return () => {
      aliveRef.current = false
      window.removeEventListener('keydown', onKeyDown)
      offSession()
      offChunks()
      if (bubbleRef.current.stream.activeRequestId) {
        void cancelTranslateStream(bubbleRef.current.stream.activeRequestId)
      }
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current)
    }
  }, [handleIncomingSession, handleClose])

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

  const activeDisplay = useMemo(
    () => getTranslatorDisplayName(activeTranslator, config, meta.providerMeta),
    [activeTranslator, config, meta.providerMeta],
  )

  function handleEngineChange(next: ActiveTranslator) {
    translatorRef.current = next
    setTranslator(next)
    const optimistic = mergeBubbleTranslatorConfig(configRef.current, next)
    configRef.current = optimistic
    setConfig(optimistic)

    const saveSeq = ++engineSaveSeqRef.current
    void (async () => {
      try {
        // Re-read freshest config before saving so concurrent edits (e.g. ocrProfile) are never rolled back
        const latest = await getConfig()
        if (!aliveRef.current || saveSeq !== engineSaveSeqRef.current) return
        const merged = mergeBubbleTranslatorConfig(latest, next)
        configRef.current = merged
        setConfig(merged)
        await saveConfig(merged)
      } catch {
        // Non-blocking quick switch
      }
    })()

    const cur = bubbleRef.current
    if (cur.sessionId && cur.sourceText.trim()) {
      void runTranslation(cur.sessionId, cur.sessionSeq, cur.sourceText, { translator: next })
    }
  }

  function handleLangChange(nextLang: TargetLanguageCode) {
    targetLangRef.current = nextLang
    setTargetLang(nextLang)
    const cur = bubbleRef.current
    if (cur.sessionId && cur.sourceText.trim()) {
      void runTranslation(cur.sessionId, cur.sessionSeq, cur.sourceText, { targetLang: nextLang })
    }
  }

  async function handleCopy() {
    const text = bubbleRef.current.stream.output.trim()
    if (!text) return
    try {
      await navigator.clipboard.writeText(text)
      notify('已复制译文')
    } catch {
      notify('复制失败')
    }
  }

  async function handleExpand() {
    const source = bubbleRef.current.sourceText.trim()
    if (!source) return
    // Immediately invalidate current session so late config/stream responses cannot fire after expanding
    const { state: invalidated, cancelledRequestId } = invalidateBubbleSession(bubbleRef.current)
    bubbleRef.current = invalidated
    setBubble(invalidated)
    if (cancelledRequestId) {
      void cancelTranslateStream(cancelledRequestId)
    }
    try {
      await expandBubbleToTranslate(source)
    } catch (error) {
      notify(errorText(error))
    }
  }

  const { stream, sourceText } = bubble

  return (
    <div className="bubble-shell" style={{ opacity: opacity / 100 }}>
      <div className="bubble-card glass" role="dialog" aria-label="划词翻译">
        <header className="bubble-topbar" data-tauri-drag-region="deep">
          <div className="bubble-controls">
            <select data-tauri-drag-region="false"
              className="bubble-select bubble-engine-select"
              aria-label="翻译引擎"
              title={`当前引擎：${activeDisplay.label}`}
              value={encodeTranslatorValue(activeTranslator)}
              onChange={(event) => {
                const parsed = decodeTranslatorValue(event.target.value)
                if (parsed) handleEngineChange(parsed)
              }}
            >
              {traditionalOptions.length > 0 && (
                <optgroup label="极速机翻">
                  {traditionalOptions.map((opt) => (
                    <option key={opt.value} value={opt.value}>{opt.shortLabel}</option>
                  ))}
                </optgroup>
              )}
              {llmOptions.length > 0 && (
                <optgroup label="大模型">
                  {llmOptions.map((opt) => (
                    <option key={opt.value} value={opt.value} title={opt.label}>{opt.shortLabel}</option>
                  ))}
                </optgroup>
              )}
            </select>

            <select data-tauri-drag-region="false"
              className="bubble-select bubble-lang-select"
              aria-label="目标语种"
              value={targetLang}
              onChange={(event) => handleLangChange(event.target.value as TargetLanguageCode)}
            >
              {TARGET_LANGUAGES.map((lang) => (
                <option key={lang.code} value={lang.code}>{lang.label}</option>
              ))}
            </select>
          </div>

          <div className="bubble-actions">
            <button data-tauri-drag-region="false"
              type="button"
              className="icon-btn"
              aria-label="复制译文"
              title="一键复制译文"
              disabled={!stream.output.trim()}
              onClick={() => void handleCopy()}
            >
              <ToolIcon name="copy" />
            </button>
            <button data-tauri-drag-region="false"
              type="button"
              className="icon-btn"
              aria-label="展开到翻译窗"
              title="展开到翻译窗"
              disabled={!sourceText.trim()}
              onClick={() => void handleExpand()}
            >
              <ToolIcon name="expand" />
            </button>
            <button data-tauri-drag-region="false"
              type="button"
              className="icon-btn"
              aria-label="关闭气泡"
              title="关闭 (Esc)"
              onClick={() => void handleClose()}
            >
              <ToolIcon name="close" />
            </button>
          </div>
        </header>

        {sourceText && (
          <div className="bubble-source" title={sourceText}>
            {sourceText}
          </div>
        )}

        <div className="bubble-output" aria-live="polite">
          {bubble.notice ? <span role="status">{bubble.notice}</span> : stream.error ? (
            <div className="bubble-error" role="alert">
              <div className="bubble-error-msg">
                <ToolIcon name="alert" />
                <span>{stream.error}</span>
              </div>
              <div className="bubble-error-actions">
                {!(activeTranslator.kind === 'traditional' && activeTranslator.id === 'bing') && (
                  <button
                    type="button"
                    className="btn primary"
                    onClick={() => handleEngineChange({ kind: 'traditional', id: 'bing' })}
                  >
                    <ToolIcon name="bolt" />
                    <span>切至免 Key Bing</span>
                  </button>
                )}
                <button
                  type="button"
                  className="btn"
                  onClick={() => {
                    const cur = bubbleRef.current
                    if (cur.sessionId && cur.sourceText.trim()) {
                      void runTranslation(cur.sessionId, cur.sessionSeq, cur.sourceText)
                    }
                  }}
                >
                  重试
                </button>
              </div>
            </div>
          ) : stream.output ? (
            <>
              {stream.output}
              {stream.streaming && <span className="stream-caret" aria-hidden="true" />}
            </>
          ) : stream.streaming ? (
            <span className="bubble-placeholder">
              正在使用 {activeDisplay.label} 翻译…
              <span className="stream-caret" aria-hidden="true" />
            </span>
          ) : (
            <span className="bubble-placeholder">
              选中任意文本按 {selectionKey} 即可极速翻译
            </span>
          )}
        </div>

        <footer className="bubble-footer" data-tauri-drag-region="deep">
          <span className="bubble-footer-meta">
            {activeDisplay.label} · {languageLabel(targetLang)}
          </span>
          <span className="bubble-footer-meta">
            {toast ?? (stream.streaming ? '翻译中…' : 'Esc 关闭')}
          </span>
        </footer>
      </div>
    </div>
  )
}
