import { useEffect, useMemo, useRef, useState } from 'react'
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
  applyStreamChunk,
  beginStream,
  cancelStream,
  createInitialStreamState,
  extractErrorCode,
  failStream,
  HISTORY_LIMIT,
  languageLabel,
  normalizeTargetLanguage,
  pushTranslationHistory,
  readTranslationHistory,
  saveTranslationHistory,
  SOURCE_LANGUAGES,
  swapLanguages,
  TARGET_LANGUAGES,
  type SourceLanguageCode,
  type StreamState,
  type TargetLanguageCode,
  type TranslationHistoryItem,
} from '../engine/translateSession'
import { getConfig, hasSecret, saveConfig } from '../ipc/config'
import { getTranslatePrefill, subscribeTranslatePrefill } from '../ipc/bubble'
import { errorText, isTauri } from '../ipc/client'
import {
  cancelTranslateStream,
  startTranslateStream,
  subscribeTranslationChunks,
} from '../ipc/translate'

function formatTime(timestamp: number): string {
  const date = new Date(timestamp)
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

export function TranslateView() {
  const [config, setConfig] = useState<AppConfig>(() => structuredClone(DEFAULT_CONFIG))
  const [meta, setMeta] = useState<ExtendedConfigMeta>(() => readExtendedMeta())
  const [secretStatus, setSecretStatus] = useState<Record<string, boolean>>({})
  const [sourceLang, setSourceLang] = useState<SourceLanguageCode>('auto')
  const [targetLang, setTargetLang] = useState<TargetLanguageCode>('zh-CN')
  const [translator, setTranslator] = useState<ActiveTranslator>(() => ({ ...DEFAULT_ACTIVE_TRANSLATOR }))
  const [inputText, setInputText] = useState('')
  const [stream, setStream] = useState<StreamState>(createInitialStreamState)
  const [history, setHistory] = useState<TranslationHistoryItem[]>(() => readTranslationHistory())
  const [historyOpen, setHistoryOpen] = useState(false)
  const [toast, setToast] = useState<string | null>(null)

  const streamRef = useRef(stream)
  streamRef.current = stream
  const configRef = useRef(config)
  configRef.current = config
  const translatorRef = useRef<ActiveTranslator>(translator)
  translatorRef.current = translator
  const targetLangRef = useRef<TargetLanguageCode>(targetLang)
  targetLangRef.current = targetLang
  const sourceLangRef = useRef<SourceLanguageCode>(sourceLang)
  sourceLangRef.current = sourceLang
  const configLoadedRef = useRef(false)
  const prefillGenRef = useRef(0)
  const pendingPrefillRef = useRef<{ text: string; gen: number } | null>(null)
  const prefillPushedRef = useRef(false)
  const configLoadSeqRef = useRef(0)
  const opSeqRef = useRef(0)
  const userOverrodeTranslatorRef = useRef(false)
  const saveConfigPromiseRef = useRef<Promise<void> | null>(null)
  const translateFnRef = useRef<
    (overrideTranslator?: ActiveTranslator, overrideText?: string, fromPrefill?: boolean) => Promise<void>
  >(async () => {})
  const pendingMetaRef = useRef<{
    requestId: string
    sourceLang: SourceLanguageCode
    targetLang: TargetLanguageCode
    sourceText: string
    providerId: string
    modelLabel: string
  } | null>(null)
  const toastTimerRef = useRef<number | null>(null)

  function discardInFlightStream(): void {
    const activeId = streamRef.current.activeRequestId
    pendingMetaRef.current = null
    const cancelled = cancelStream(streamRef.current)
    streamRef.current = cancelled
    setStream(cancelled)
    if (activeId) {
      void cancelTranslateStream(activeId)
    }
  }

  function notify(message: string) {
    setToast(message)
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current)
    toastTimerRef.current = window.setTimeout(() => {
      setToast((current) => (current === message ? null : current))
      toastTimerRef.current = null
    }, 2200)
  }

  useEffect(() => {
    let alive = true
    const loadConfig = async (): Promise<void> => {
      const loadSeq = ++configLoadSeqRef.current
      const seqAtStart = opSeqRef.current
      if (saveConfigPromiseRef.current) {
        try {
          await saveConfigPromiseRef.current
        } catch {
          // Ignore save failure before reloading
        }
      }
      try {
        const loaded = await getConfig()
        if (!alive || loadSeq !== configLoadSeqRef.current) return
        const nextMeta = readExtendedMeta()
        const traditionalSecretIds = TRADITIONAL_ENGINE_PRESETS
          .map((preset) => preset.secretProviderId)
          .filter((id): id is string => Boolean(id))
        const allIds = [...loaded.providers.map((p) => p.id), ...traditionalSecretIds]
        const secretEntries = await Promise.all(
          allIds.map(async (id) => {
            try {
              return [id, await hasSecret(id)] as const
            } catch {
              return [id, false] as const
            }
          }),
        )
        if (!alive || loadSeq !== configLoadSeqRef.current) return
        const secrets = Object.fromEntries(secretEntries)
        configLoadedRef.current = true
        configRef.current = loaded
        setConfig(loaded)
        setMeta(nextMeta)
        setSecretStatus(secrets)
        const resolvedLang = normalizeTargetLanguage(loaded.targetLanguage)
        targetLangRef.current = resolvedLang
        setTargetLang(resolvedLang)
        let resolvedTranslator = translatorRef.current
        if (!userOverrodeTranslatorRef.current && opSeqRef.current === seqAtStart) {
          resolvedTranslator = resolveActiveTranslator(loaded, secrets, nextMeta.providerMeta)
          translatorRef.current = resolvedTranslator
          setTranslator(resolvedTranslator)
        }
        const pending = pendingPrefillRef.current
        if (pending && pending.gen === prefillGenRef.current) {
          // Consume once so window focus / reuse never double-triggers this prefill
          pendingPrefillRef.current = null
          setInputText(pending.text)
          void translateFnRef.current(resolvedTranslator, pending.text, true)
        }
      } catch {
        // Keep configLoadedRef false on initial failure so we never overwrite disk config with defaults
      }
    }
    void loadConfig()
    const onFocus = () => {
      setMeta(readExtendedMeta())
      userOverrodeTranslatorRef.current = false
      void loadConfig()
    }
    window.addEventListener('focus', onFocus)

    const applyPrefill = (text: string) => {
      const cleaned = text.trim()
      if (!cleaned) return
      const gen = ++prefillGenRef.current
      pendingPrefillRef.current = { text: cleaned, gen }
      setInputText(cleaned)
      // Always refresh latest config before running prefill so reused windows use current engine/language once
      userOverrodeTranslatorRef.current = false
      void loadConfig()
    }

    const offPrefill = subscribeTranslatePrefill((prefill) => {
      if (!alive || !prefill.text?.trim()) return
      prefillPushedRef.current = true
      applyPrefill(prefill.text)
    })

    void getTranslatePrefill().then((pulled) => {
      if (!alive || !pulled || prefillPushedRef.current) return
      applyPrefill(pulled.text)
    })

    const unsubscribe = subscribeTranslationChunks((chunk) => {
      if (!alive) return
      const next = applyStreamChunk(streamRef.current, chunk)
      if (next === streamRef.current) return
      streamRef.current = next
      setStream(next)

      if (chunk.done && !chunk.error) {
        const pending = pendingMetaRef.current
        if (pending && pending.requestId === chunk.requestId && next.output.trim()) {
          pendingMetaRef.current = null
          const item: TranslationHistoryItem = {
            id: createId(),
            sourceLang: pending.sourceLang,
            targetLang: pending.targetLang,
            sourceText: pending.sourceText,
            translatedText: next.output,
            providerId: pending.providerId,
            modelLabel: pending.modelLabel,
            createdAt: Date.now(),
          }
          setHistory((prev) => {
            const updated = pushTranslationHistory(prev, item, HISTORY_LIMIT)
            saveTranslationHistory(updated)
            return updated
          })
        }
      }
    })

    return () => {
      alive = false
      window.removeEventListener('focus', onFocus)
      offPrefill()
      unsubscribe()
      if (streamRef.current.activeRequestId) {
        void cancelTranslateStream(streamRef.current.activeRequestId)
      }
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current)
    }
  }, [])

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

  async function handleTranslatorSwitch(next: ActiveTranslator): Promise<number> {
    const seq = ++opSeqRef.current
    userOverrodeTranslatorRef.current = true
    discardInFlightStream()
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
    if (!configLoadedRef.current) {
      return seq
    }
    const saveTask = saveConfig(nextConfig)
      .catch(() => {
        // Non-blocking quick switch
      })
      .finally(() => {
        if (saveConfigPromiseRef.current === saveTask) {
          saveConfigPromiseRef.current = null
        }
      })
    saveConfigPromiseRef.current = saveTask
    await saveTask
    return seq
  }

  function handleSwapLanguages() {
    const swapped = swapLanguages(sourceLang, targetLang)
    setSourceLang(swapped.source)
    setTargetLang(swapped.target)
  }

  async function handleTranslate(
    overrideTranslator?: ActiveTranslator,
    overrideText?: string,
    fromPrefill = false,
  ) {
    if (!fromPrefill) {
      prefillGenRef.current += 1
      pendingPrefillRef.current = null
    }
    const text = (overrideText ?? inputText).trim()
    if (!text) {
      notify('请输入需要翻译的文本')
      return
    }
    opSeqRef.current += 1
    const targetTranslator = overrideTranslator ?? activeTranslator
    const activeTargetLang = targetLangRef.current
    const activeSourceLang = sourceLangRef.current
    const currentConfig = configRef.current
    const display = getTranslatorDisplayName(targetTranslator, currentConfig, meta.providerMeta)

    // Rotate activeRequestId synchronously before cancelling the old stream so no
    // stale chunks or late failures from the previous request can bleed into the new run.
    const previousRequestId = streamRef.current.activeRequestId
    const requestId = createId()
    const nextState = beginStream(requestId)
    streamRef.current = nextState
    setStream(nextState)
    pendingMetaRef.current = {
      requestId,
      sourceLang: activeSourceLang,
      targetLang: activeTargetLang,
      sourceText: text,
      providerId: targetTranslator.id,
      modelLabel: `${display.label}（${display.kindTag}）`,
    }

    if (previousRequestId) {
      void cancelTranslateStream(previousRequestId)
    }

    try {
      await startTranslateStream({
        requestId,
        providerId: targetTranslator.id,
        ...(targetTranslator.kind === 'traditional' ? { engineId: targetTranslator.id } : {}),
        text,
        targetLanguage: activeTargetLang,
        ...(targetTranslator.kind === 'llm' ? { systemPrompt: currentConfig.systemPrompt } : {}),
      })
    } catch (error) {
      if (streamRef.current.activeRequestId !== requestId) return
      const failed = failStream(
        streamRef.current,
        requestId,
        errorText(error),
        extractErrorCode(error),
      )
      streamRef.current = failed
      setStream(failed)
      if (pendingMetaRef.current?.requestId === requestId) {
        pendingMetaRef.current = null
      }
    }
  }
  translateFnRef.current = handleTranslate

  async function handleCancel() {
    opSeqRef.current += 1
    const activeId = streamRef.current.activeRequestId
    pendingMetaRef.current = null
    const cancelled = cancelStream(streamRef.current)
    streamRef.current = cancelled
    setStream(cancelled)
    if (activeId) {
      await cancelTranslateStream(activeId)
    }
    notify('已取消翻译')
  }

  async function copyText(text: string, label = '已复制译文') {
    if (!text.trim()) return
    try {
      await navigator.clipboard.writeText(text)
      notify(label)
    } catch {
      notify('复制失败，请手动选中复制')
    }
  }

  function handleClearInput() {
    prefillGenRef.current += 1
    pendingPrefillRef.current = null
    if (streamRef.current.streaming) {
      void handleCancel()
    }
    setInputText('')
    const reset = createInitialStreamState()
    streamRef.current = reset
    setStream(reset)
  }

  function openSettingsGuide() {
    if (!isTauri()) {
      location.hash = '#settings'
      return
    }
    notify('请从系统托盘打开「设置」→「翻译引擎」配置密钥')
  }

  async function handleFallbackToBing() {
    const bing: ActiveTranslator = { kind: 'traditional', id: 'bing' }
    const seq = await handleTranslatorSwitch(bing)
    // Abort delayed fallback if the user switched engines or started a newer request during saveConfig
    if (opSeqRef.current !== seq || streamRef.current.activeRequestId !== null) return
    if (inputText.trim()) {
      void handleTranslate(bing)
    }
  }

  function applyHistoryItem(item: TranslationHistoryItem) {
    prefillGenRef.current += 1
    pendingPrefillRef.current = null
    if (streamRef.current.streaming) void handleCancel()
    setSourceLang(item.sourceLang)
    setTargetLang(item.targetLang)
    setInputText(item.sourceText)
    const restored: StreamState = {
      activeRequestId: null,
      streaming: false,
      output: item.translatedText,
      error: null,
      errorCode: null,
    }
    streamRef.current = restored
    setStream(restored)
  }

  function clearHistory() {
    setHistory([])
    saveTranslationHistory([])
    notify('已清空翻译历史')
  }

  const needsConfigHint = Boolean(
    stream.error &&
      (stream.errorCode === 'unauthorized' ||
        stream.errorCode === 'notFound' ||
        /api\s*key|密钥|凭据|未配置|provider|401|403|网络|连接|超时/i.test(stream.error)),
  )

  return (
    <div className="translate-root">
      <header className="translate-topbar glass">
        <div className="lang-group">
          <select
            className="lang-select"
            aria-label="源语言"
            value={sourceLang}
            onChange={(event) => setSourceLang(event.target.value as SourceLanguageCode)}
          >
            {SOURCE_LANGUAGES.map((lang) => (
              <option key={lang.code} value={lang.code}>{lang.label}</option>
            ))}
          </select>

          <button
            type="button"
            className="icon-btn"
            aria-label="互换语种"
            title="一键互换语种"
            onClick={handleSwapLanguages}
          >
            <ToolIcon name="swap" />
          </button>

          <select
            className="lang-select"
            aria-label="目标语言"
            value={targetLang}
            onChange={(event) => setTargetLang(event.target.value as TargetLanguageCode)}
          >
            {TARGET_LANGUAGES.map((lang) => (
              <option key={lang.code} value={lang.code}>{lang.label}</option>
            ))}
          </select>
        </div>

        <div className="topbar-right">
          <select
            className="model-select"
            aria-label="当前翻译引擎"
            title={activeDisplay.label}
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
                  <option key={opt.value} value={opt.value} title={opt.label}>{opt.shortLabel}</option>
                ))}
              </optgroup>
            )}
          </select>

          <button
            type="button"
            className="history-btn"
            aria-pressed={historyOpen}
            title="历史记录（最近 30 条）"
            onClick={() => setHistoryOpen((value) => !value)}
          >
            <ToolIcon name="history" />
            <span>{history.length}</span>
          </button>
        </div>
      </header>

      <div className={`translate-body${historyOpen ? ' with-history' : ''}`}>
        <div className="translate-panes">
          <section className="translate-pane glass">
            <textarea
              className="translate-input"
              value={inputText}
              placeholder="输入或粘贴待翻译文本，按 Ctrl+Enter 立即翻译…"
              onChange={(event) => {
                // Any manual user edit immediately cancels pending auto-prefill
                prefillGenRef.current += 1
                pendingPrefillRef.current = null
                setInputText(event.target.value)
              }}
              onKeyDown={(event) => {
                if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
                  event.preventDefault()
                  void handleTranslate()
                }
              }}
            />
            <div className="pane-footer">
              <span className="pane-meta">
                <span>{inputText.length} 字</span>
                <span>Ctrl+Enter 翻译</span>
              </span>
              <div className="pane-actions">
                <button
                  type="button"
                  className="btn ghost"
                  disabled={!inputText && !stream.output}
                  onClick={handleClearInput}
                >
                  清空
                </button>
                {stream.streaming ? (
                  <button type="button" className="btn danger" onClick={() => void handleCancel()}>
                    <ToolIcon name="stop" />
                    <span>取消</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn primary"
                    disabled={!inputText.trim()}
                    onClick={() => void handleTranslate()}
                  >
                    <ToolIcon name="translate" />
                    <span>翻译</span>
                  </button>
                )}
              </div>
            </div>
          </section>

          <section className="translate-pane glass">
            <div className="translate-output-scroll" aria-live="polite">
              {stream.error ? (
                <div className="translate-error-box" role="alert">
                  <div className="translate-error-head">
                    <ToolIcon name="alert" />
                    <span>翻译未完成</span>
                  </div>
                  <div>{stream.error}</div>
                  {needsConfigHint && (
                    <div className="action-row">
                      {!(activeTranslator.kind === 'traditional' && activeTranslator.id === 'bing') && (
                        <button type="button" className="btn primary" onClick={() => void handleFallbackToBing()}>
                          <ToolIcon name="bolt" />
                          <span>切至免 Key Bing 翻译</span>
                        </button>
                      )}
                      <button type="button" className="btn" onClick={openSettingsGuide}>
                        <ToolIcon name="settings" />
                        <span>前往设置配置密钥</span>
                      </button>
                      <button type="button" className="btn ghost" onClick={() => void handleTranslate()}>
                        <ToolIcon name="refresh" />
                        <span>重试</span>
                      </button>
                    </div>
                  )}
                </div>
              ) : stream.output ? (
                <>
                  {stream.output}
                  {stream.streaming && <span className="stream-caret" aria-hidden="true" />}
                </>
              ) : stream.streaming ? (
                <span className="translate-placeholder">
                  正在使用 {activeDisplay.label} 翻译…
                  <span className="stream-caret" aria-hidden="true" />
                </span>
              ) : (
                <span className="translate-placeholder">
                  译文将在此实时呈现（当前：{activeDisplay.label} · {activeDisplay.kindTag}）
                </span>
              )}
            </div>

            <div className="pane-footer">
              <span className="pane-meta">
                {stream.streaming
                  ? activeTranslator.kind === 'traditional'
                    ? '极速机翻中…'
                    : '流式生成中…'
                  : stream.output
                    ? `译文 ${stream.output.length} 字 · ${languageLabel(targetLang)}`
                    : `${activeDisplay.kindTag} · ${activeDisplay.label}`}
              </span>
              <div className="pane-actions">
                {stream.streaming && (
                  <button type="button" className="btn danger" onClick={() => void handleCancel()}>
                    <ToolIcon name="stop" />
                    <span>停止</span>
                  </button>
                )}
                <button
                  type="button"
                  className="btn"
                  disabled={!stream.output.trim()}
                  onClick={() => void copyText(stream.output)}
                >
                  <ToolIcon name="copy" />
                  <span>复制译文</span>
                </button>
              </div>
            </div>
          </section>
        </div>

        {historyOpen && (
          <aside className="history-drawer glass" aria-label="翻译历史">
            <div className="history-head">
              <strong>历史记录 ({history.length}/{HISTORY_LIMIT})</strong>
              <button
                type="button"
                className="btn ghost"
                disabled={history.length === 0}
                onClick={clearHistory}
              >
                清空
              </button>
            </div>
            <div className="history-list">
              {history.length === 0 ? (
                <div className="history-empty">暂无翻译历史</div>
              ) : (
                history.map((item) => (
                  <div
                    key={item.id}
                    className="history-item"
                    role="button"
                    tabIndex={0}
                    onClick={() => applyHistoryItem(item)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault()
                        applyHistoryItem(item)
                      }
                    }}
                  >
                    <div className="history-item-top">
                      <span>{languageLabel(item.sourceLang)} → {languageLabel(item.targetLang)}</span>
                      <span>{formatTime(item.createdAt)}</span>
                    </div>
                    <div className="history-item-src">{item.sourceText}</div>
                    <div className="history-item-dst">{item.translatedText}</div>
                    <div className="history-item-top">
                      <span>{item.modelLabel}</span>
                      <button
                        type="button"
                        className="btn ghost"
                        onClick={(event) => {
                          event.stopPropagation()
                          void copyText(item.translatedText, '已复制历史译文')
                        }}
                      >
                        复制
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          </aside>
        )}
      </div>

      {toast && <div className="toast glass">{toast}</div>}
    </div>
  )
}
