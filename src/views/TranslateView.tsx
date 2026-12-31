import { useEffect, useMemo, useRef, useState } from 'react'
import { ToolIcon } from '../components/icons'
import { createId } from '../engine/annotationEngine'
import {
  DEFAULT_CONFIG,
  inferProviderLabel,
  readExtendedMeta,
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
  resolveActiveProviderId,
  saveTranslationHistory,
  SOURCE_LANGUAGES,
  swapLanguages,
  TARGET_LANGUAGES,
  type SourceLanguageCode,
  type StreamState,
  type TargetLanguageCode,
  type TranslationHistoryItem,
} from '../engine/translateSession'
import { getConfig, saveConfig } from '../ipc/config'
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
  const [sourceLang, setSourceLang] = useState<SourceLanguageCode>('auto')
  const [targetLang, setTargetLang] = useState<TargetLanguageCode>('zh-CN')
  const [providerId, setProviderId] = useState<string>('')
  const [inputText, setInputText] = useState('')
  const [stream, setStream] = useState<StreamState>(createInitialStreamState)
  const [history, setHistory] = useState<TranslationHistoryItem[]>(() => readTranslationHistory())
  const [historyOpen, setHistoryOpen] = useState(false)
  const [toast, setToast] = useState<string | null>(null)

  const streamRef = useRef(stream)
  streamRef.current = stream
  const pendingMetaRef = useRef<{
    requestId: string
    sourceLang: SourceLanguageCode
    targetLang: TargetLanguageCode
    sourceText: string
    providerId: string
    modelLabel: string
  } | null>(null)
  const toastTimerRef = useRef<number | null>(null)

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
    const loadConfig = async () => {
      try {
        const loaded = await getConfig()
        if (!alive) return
        setConfig(loaded)
        setMeta(readExtendedMeta())
        setTargetLang(normalizeTargetLanguage(loaded.targetLanguage))
        setProviderId((prev) => resolveActiveProviderId(loaded.providers, loaded.activeId, prev))
      } catch {
        // Keep defaults
      }
    }
    void loadConfig()
    const onFocus = () => {
      setMeta(readExtendedMeta())
      void loadConfig()
    }
    window.addEventListener('focus', onFocus)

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
      unsubscribe()
      if (streamRef.current.activeRequestId) {
        void cancelTranslateStream(streamRef.current.activeRequestId)
      }
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current)
    }
  }, [])

  const activeProvider = useMemo(
    () => config.providers.find((item) => item.id === providerId) ?? config.providers[0] ?? null,
    [config.providers, providerId],
  )

  async function handleProviderSwitch(nextId: string) {
    setProviderId(nextId)
    const nextConfig: AppConfig = { ...config, activeId: nextId || null }
    setConfig(nextConfig)
    try {
      await saveConfig(nextConfig)
    } catch {
      // Non-blocking quick switch
    }
  }

  function handleSwapLanguages() {
    const swapped = swapLanguages(sourceLang, targetLang)
    setSourceLang(swapped.source)
    setTargetLang(swapped.target)
  }

  async function handleTranslate() {
    const text = inputText.trim()
    if (!text) {
      notify('请输入需要翻译的文本')
      return
    }
    if (!activeProvider) {
      setStream({
        activeRequestId: null,
        streaming: false,
        output: '',
        error: '尚未配置大模型提供方，请先在设置中心添加模型并配置 API Key。',
        errorCode: 'notFound',
      })
      return
    }

    // Rotate activeRequestId synchronously before cancelling the old stream so no
    // stale chunks or late failures from the previous request can bleed into the new run.
    const previousRequestId = streamRef.current.activeRequestId
    const requestId = createId()
    const nextState = beginStream(requestId)
    streamRef.current = nextState
    setStream(nextState)
    pendingMetaRef.current = {
      requestId,
      sourceLang,
      targetLang,
      sourceText: text,
      providerId: activeProvider.id,
      modelLabel: activeProvider.model || inferProviderLabel(activeProvider, meta.providerMeta),
    }

    if (previousRequestId) {
      void cancelTranslateStream(previousRequestId)
    }

    try {
      await startTranslateStream({
        requestId,
        providerId: activeProvider.id,
        text,
        targetLanguage: targetLang,
        systemPrompt: config.systemPrompt,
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

  async function handleCancel() {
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
    notify('请从系统托盘打开「设置」→「大模型引擎」配置 API Key')
  }

  function applyHistoryItem(item: TranslationHistoryItem) {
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
            aria-label="当前文本翻译模型"
            title="快捷切换文本模型"
            value={activeProvider?.id ?? ''}
            onChange={(event) => void handleProviderSwitch(event.target.value)}
          >
            {config.providers.length === 0 ? (
              <option value="">未配置模型</option>
            ) : (
              config.providers.map((provider) => (
                <option key={provider.id} value={provider.id}>
                  {inferProviderLabel(provider, meta.providerMeta)} · {provider.model}
                </option>
              ))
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
              onChange={(event) => setInputText(event.target.value)}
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
                      <button type="button" className="btn" onClick={openSettingsGuide}>
                        <ToolIcon name="settings" />
                        <span>前往设置配置模型与 API Key</span>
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
                  正在连接模型并实时生成译文…
                  <span className="stream-caret" aria-hidden="true" />
                </span>
              ) : (
                <span className="translate-placeholder">译文将在此实时流式呈现</span>
              )}
            </div>

            <div className="pane-footer">
              <span className="pane-meta">
                {stream.streaming
                  ? '流式生成中…'
                  : stream.output
                    ? `译文 ${stream.output.length} 字 · ${languageLabel(targetLang)}`
                    : activeProvider
                      ? `模型：${activeProvider.model}`
                      : '未选择模型'}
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
