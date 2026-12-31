import { useEffect, useMemo, useRef, useState } from 'react'
import { ToolIcon } from '../components/icons'
import {
  ACTION_META,
  applyThemeMode,
  createProviderFromPreset,
  DEFAULT_CONFIG,
  DEFAULT_SETTINGS,
  DEFAULT_SYSTEM_PROMPT,
  formatKeyToAccelerator,
  hasEndpointOriginChanged,
  inferProviderLabel,
  PROVIDER_PRESETS,
  providerRequiresApiKey,
  readExtendedMeta,
  readThemeMode,
  saveExtendedMeta,
  saveThemeMode,
  type AppConfig,
  type AppSettings,
  type ExtendedConfigMeta,
  type ModelProvider,
  type ProviderPreset,
  type ThemeMode,
} from '../engine/configModel'
import { TARGET_LANGUAGES, normalizeTargetLanguage } from '../engine/translateSession'
import {
  applyOcrDownloadProgress,
  DEFAULT_OCR_MODEL_INFO,
  formatBytes,
  isModelMissing,
  type OcrModelInfo,
} from '../engine/ocrSession'
import {
  deleteSecret,
  getConfig,
  getSettings,
  hasSecret,
  saveConfig,
  setAutostart,
  setSecret,
  subscribeSettingsEvents,
  testLlmConnection,
  updateSettings,
  updateShortcut,
} from '../ipc/config'
import {
  cancelOcrModelDownload,
  deleteOcrModel,
  getOcrModelStatus,
  startOcrModelDownload,
  subscribeOcrDownloadProgress,
} from '../ipc/ocr'
import { errorText, isTauri } from '../ipc/client'
import type { Action } from '../types/ipc'

type NavTab = 'models' | 'general'

interface TestResult {
  status: 'idle' | 'testing' | 'ok' | 'error'
  latencyMs?: number
  message?: string
}

export function SettingsView() {
  const [tab, setTab] = useState<NavTab>('models')
  const [config, setConfig] = useState<AppConfig>(() => structuredClone(DEFAULT_CONFIG))
  const [meta, setMeta] = useState<ExtendedConfigMeta>(() => readExtendedMeta())
  const [settings, setSettings] = useState<AppSettings>(() => structuredClone(DEFAULT_SETTINGS))
  const [theme, setTheme] = useState<ThemeMode>(() => readThemeMode())
  const [selectedId, setSelectedId] = useState<string>(DEFAULT_CONFIG.providers[0]?.id ?? '')
  const [secretStatus, setSecretStatus] = useState<Record<string, boolean>>({})
  const [savedUrls, setSavedUrls] = useState<Record<string, string>>({})
  const [apiKeyDraft, setApiKeyDraft] = useState('')
  const [showKeyDraft, setShowKeyDraft] = useState(false)
  const [savingProvider, setSavingProvider] = useState(false)
  const [testResult, setTestResult] = useState<TestResult>({ status: 'idle' })
  const [recordingAction, setRecordingAction] = useState<Action | null>(null)
  const [shortcutConflict, setShortcutConflict] = useState<string | null>(null)
  const [saveDirDraft, setSaveDirDraft] = useState('')
  const [ocrModel, setOcrModel] = useState<OcrModelInfo>(DEFAULT_OCR_MODEL_INFO)
  const [ocrBusy, setOcrBusy] = useState(false)
  const [toast, setToast] = useState<string | null>(null)
  const toastTimerRef = useRef<number | null>(null)

  function notify(message: string) {
    setToast(message)
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current)
    toastTimerRef.current = window.setTimeout(() => {
      setToast((current) => (current === message ? null : current))
      toastTimerRef.current = null
    }, 2400)
  }

  function snapshotUrls(providers: readonly ModelProvider[]): Record<string, string> {
    return Object.fromEntries(providers.map((item) => [item.id, item.baseUrl]))
  }

  async function refreshSecrets(providers: readonly ModelProvider[], alive: () => boolean) {
    const entries = await Promise.all(
      providers.map(async (provider) => {
        try {
          return [provider.id, await hasSecret(provider.id)] as const
        } catch {
          return [provider.id, false] as const
        }
      }),
    )
    if (!alive()) return
    setSecretStatus(Object.fromEntries(entries))
  }

  useEffect(() => {
    let alive = true
    const isAlive = () => alive

    void (async () => {
      try {
        const loadedConfig = await getConfig()
        if (!alive) return
        const providers =
          loadedConfig.providers.length > 0
            ? loadedConfig.providers
            : structuredClone(DEFAULT_CONFIG.providers)
        const normalized: AppConfig = {
          providers,
          activeId: loadedConfig.activeId ?? providers[0]?.id ?? null,
          visionId: loadedConfig.visionId ?? null,
          targetLanguage: normalizeTargetLanguage(loadedConfig.targetLanguage),
          systemPrompt: loadedConfig.systemPrompt ?? '',
        }
        setConfig(normalized)
        setSavedUrls(snapshotUrls(providers))
        setSelectedId((prev) =>
          providers.some((p) => p.id === prev) ? prev : (normalized.activeId ?? providers[0]?.id ?? ''),
        )
        await refreshSecrets(providers, isAlive)
      } catch (error) {
        if (alive) notify(`读取模型配置失败：${errorText(error)}`)
      }

      try {
        const loadedSettings = await getSettings()
        if (!alive) return
        setSettings(loadedSettings)
        setSaveDirDraft(loadedSettings.saveDirectory ?? '')
        if (loadedSettings.theme) {
          setTheme(loadedSettings.theme)
          applyThemeMode(loadedSettings.theme)
        }
      } catch (error) {
        if (alive) notify(`读取通用设置失败：${errorText(error)}`)
      }

      try {
        const modelStatus = await getOcrModelStatus()
        if (alive) setOcrModel(modelStatus)
      } catch {
        // Keep default status
      }
    })()

    const unsubscribe = subscribeSettingsEvents({
      onSettingsChanged: (next) => {
        if (!alive) return
        setSettings(next)
        setSaveDirDraft(next.saveDirectory ?? '')
        if (next.theme) {
          setTheme(next.theme)
          applyThemeMode(next.theme)
        }
      },
      onShortcutConflict: (conflict) => {
        if (!alive) return
        const actionName = ACTION_META.find((item) => item.action === conflict.action)?.label ?? conflict.action
        setShortcutConflict(`快捷键 ${conflict.accelerator}（${actionName}）与其他程序冲突，已保留原绑定`)
      },
    })

    const unsubscribeOcr = subscribeOcrDownloadProgress((update) => {
      if (!alive) return
      setOcrModel((prev) => {
        const next = applyOcrDownloadProgress(prev, update)
        if (next.state === 'ready' && prev.state !== 'ready') {
          void getOcrModelStatus()
            .then((fresh) => {
              if (alive) setOcrModel(fresh)
            })
            .catch(() => {})
        }
        return next
      })
    })

    return () => {
      alive = false
      unsubscribe()
      unsubscribeOcr()
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current)
    }
  }, [])

  useEffect(() => {
    if (!recordingAction) return
    const onKeyDown = (event: KeyboardEvent) => {
      event.preventDefault()
      event.stopPropagation()
      if (event.key === 'Escape') {
        setRecordingAction(null)
        return
      }
      const accelerator = formatKeyToAccelerator(event)
      if (!accelerator) return
      const targetAction = recordingAction
      setRecordingAction(null)
      void commitShortcut(targetAction, accelerator)
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [recordingAction])

  const selectedProvider = useMemo(
    () => config.providers.find((item) => item.id === selectedId) ?? config.providers[0] ?? null,
    [config.providers, selectedId],
  )

  function updateExtended(updater: (prev: ExtendedConfigMeta) => ExtendedConfigMeta) {
    setMeta((prev) => {
      const next = updater(prev)
      saveExtendedMeta(next)
      return next
    })
  }

  function selectProvider(id: string) {
    setSelectedId(id)
    setApiKeyDraft('')
    setShowKeyDraft(false)
    setTestResult({ status: 'idle' })
  }

  function addPreset(preset: ProviderPreset) {
    const existingIds = config.providers.map((item) => item.id)
    const { provider, meta: providerMeta } = createProviderFromPreset(preset, existingIds)
    const nextConfig: AppConfig = {
      ...config,
      providers: [...config.providers, provider],
      activeId: config.activeId ?? provider.id,
    }
    setConfig(nextConfig)
    updateExtended((prev) => ({
      ...prev,
      providerMeta: { ...prev.providerMeta, [provider.id]: providerMeta },
    }))
    selectProvider(provider.id)
    void saveConfig(nextConfig).then(
      () => {
        setSavedUrls((prev) => ({ ...prev, [provider.id]: provider.baseUrl }))
        notify(`已新增 ${providerMeta.label}，填写密钥后点击保存`)
      },
      (error) => notify(errorText(error)),
    )
  }

  function patchSelectedProvider(patch: Partial<ModelProvider>) {
    if (!selectedProvider) return
    setConfig((prev) => ({
      ...prev,
      providers: prev.providers.map((item) =>
        item.id === selectedProvider.id ? { ...item, ...patch } : item,
      ),
    }))
    setTestResult({ status: 'idle' })
  }

  async function persistConfigAndSecret(showToast = true): Promise<boolean> {
    if (!selectedProvider) return false
    if (!selectedProvider.baseUrl.trim() || !selectedProvider.model.trim()) {
      notify('Base URL 与 Model 不能为空')
      return false
    }
    const originChanged = hasEndpointOriginChanged(savedUrls[selectedProvider.id], selectedProvider.baseUrl)
    setSavingProvider(true)
    try {
      await saveConfig(config)
      saveExtendedMeta(meta)
      setSavedUrls(snapshotUrls(config.providers))

      const trimmedKey = apiKeyDraft.trim()
      if (trimmedKey) {
        await setSecret(selectedProvider.id, trimmedKey)
        setApiKeyDraft('')
        setShowKeyDraft(false)
      }
      const stored = await hasSecret(selectedProvider.id)
      setSecretStatus((prev) => ({ ...prev, [selectedProvider.id]: stored }))

      if (showToast) {
        if (originChanged && !trimmedKey && !stored && providerRequiresApiKey(selectedProvider, meta.providerMeta)) {
          notify('配置已保存：域名已变更，请重新输入新域名对应的 API Key')
        } else {
          notify('配置已保存')
        }
      }
      return true
    } catch (error) {
      notify(errorText(error))
      return false
    } finally {
      setSavingProvider(false)
    }
  }

  async function handleDeleteSecret() {
    if (!selectedProvider) return
    try {
      await deleteSecret(selectedProvider.id)
      setSecretStatus((prev) => ({ ...prev, [selectedProvider.id]: false }))
      setApiKeyDraft('')
      notify('已从系统凭据库删除该密钥')
    } catch (error) {
      notify(errorText(error))
    }
  }

  async function handleTestConnection() {
    if (!selectedProvider) return
    if (!selectedProvider.baseUrl.trim() || !selectedProvider.model.trim()) {
      notify('请先填写 Base URL 和 Model')
      return
    }
    setTestResult({ status: 'testing' })
    try {
      const trimmedKey = apiKeyDraft.trim()
      const latencyMs = await testLlmConnection({
        providerId: selectedProvider.id,
        baseUrl: selectedProvider.baseUrl.trim(),
        model: selectedProvider.model.trim(),
        ...(trimmedKey ? { apiKey: trimmedKey } : {}),
      })
      setTestResult({ status: 'ok', latencyMs })
    } catch (error) {
      setTestResult({ status: 'error', message: errorText(error) })
    }
  }

  async function handleRemoveProvider() {
    if (!selectedProvider || config.providers.length <= 1) {
      notify('请至少保留一个模型配置')
      return
    }
    const removedId = selectedProvider.id
    const remaining = config.providers.filter((item) => item.id !== removedId)
    const fallbackId = remaining[0]?.id ?? null
    const nextConfig: AppConfig = {
      ...config,
      providers: remaining,
      activeId: config.activeId === removedId ? fallbackId : config.activeId,
      visionId: config.visionId === removedId ? null : config.visionId,
    }
    // Delete the OS credential BEFORE removing the provider from saved config,
    // because backend secret_delete resolves (providerId, origin) from the saved provider entry.
    try {
      await deleteSecret(removedId)
    } catch {
      // Proceed even if no secret was stored for this provider
    }
    try {
      await saveConfig(nextConfig)
      setConfig(nextConfig)
      setSavedUrls(snapshotUrls(remaining))
      setSecretStatus((prev) => {
        const next = { ...prev }
        delete next[removedId]
        return next
      })
      updateExtended((prev) => {
        const nextMap = { ...prev.providerMeta }
        delete nextMap[removedId]
        return { ...prev, providerMeta: nextMap }
      })
      if (fallbackId) selectProvider(fallbackId)
      notify('已删除模型配置并清理其凭据')
    } catch (error) {
      notify(errorText(error))
    }
  }

  async function handleSlotChange(slot: 'text' | 'vlm', providerId: string | null) {
    const nextConfig: AppConfig =
      slot === 'text'
        ? { ...config, activeId: providerId }
        : { ...config, visionId: providerId }
    setConfig(nextConfig)
    try {
      await saveConfig(nextConfig)
      notify(slot === 'text' ? '已更新文本翻译模型槽' : '已更新视觉模型 (VLM) 槽')
    } catch (error) {
      notify(errorText(error))
    }
  }

  async function handleDefaultTargetChange(targetLanguage: string) {
    const nextConfig: AppConfig = { ...config, targetLanguage }
    setConfig(nextConfig)
    try {
      await saveConfig(nextConfig)
      notify('已更新默认目标语言')
    } catch (error) {
      notify(errorText(error))
    }
  }

  async function commitShortcut(action: Action, accelerator: string) {
    setShortcutConflict(null)
    try {
      await updateShortcut({ action, accelerator })
      setSettings((prev) => ({
        ...prev,
        shortcuts: prev.shortcuts.map((item) =>
          item.action === action ? { action, accelerator } : item,
        ),
      }))
      notify(`快捷键已更新为 ${accelerator}`)
    } catch (error) {
      const reason = errorText(error)
      setShortcutConflict(`快捷键 ${accelerator} 设置失败（${reason}），已保留原绑定`)
    }
  }

  async function handleThemeChange(next: ThemeMode) {
    setTheme(next)
    saveThemeMode(next)
    try {
      const updated = await updateSettings({
        language: settings.language,
        saveDirectory: settings.saveDirectory,
        theme: next,
      })
      setSettings(updated)
    } catch (error) {
      notify(errorText(error))
    }
  }

  async function handleAutostartToggle() {
    const next = !settings.autostart
    setSettings((prev) => ({ ...prev, autostart: next }))
    try {
      await setAutostart(next)
      notify(next ? '已开启开机静默自启' : '已关闭开机自启')
    } catch (error) {
      setSettings((prev) => ({ ...prev, autostart: !next }))
      notify(errorText(error))
    }
  }

  async function handleSavePreferences() {
    try {
      const updated = await updateSettings({
        language: settings.language,
        saveDirectory: saveDirDraft.trim() || null,
        theme,
      })
      setSettings(updated)
      setSaveDirDraft(updated.saveDirectory ?? '')
      notify('通用偏好已保存')
    } catch (error) {
      notify(errorText(error))
    }
  }

  async function handleStartOcrDownload() {
    setOcrBusy(true)
    setOcrModel((prev) => ({ ...prev, state: 'downloading', progress: 0, error: null }))
    try {
      await startOcrModelDownload()
    } catch (error) {
      setOcrModel((prev) => ({ ...prev, state: 'failed', error: errorText(error) }))
      notify(errorText(error))
    } finally {
      setOcrBusy(false)
    }
  }

  async function handleCancelOcrDownload() {
    try {
      await cancelOcrModelDownload()
      const fresh = await getOcrModelStatus().catch(() => DEFAULT_OCR_MODEL_INFO)
      setOcrModel(fresh)
      notify('已取消离线 OCR 模型下载')
    } catch (error) {
      notify(errorText(error))
    }
  }

  async function handleDeleteOcrModel() {
    setOcrBusy(true)
    try {
      await deleteOcrModel()
      setOcrModel({ ...DEFAULT_OCR_MODEL_INFO })
      notify('已删除本地离线 OCR 模型并释放空间')
    } catch (error) {
      notify(errorText(error))
    } finally {
      setOcrBusy(false)
    }
  }

  const selectedHasSecret = selectedProvider ? Boolean(secretStatus[selectedProvider.id]) : false
  const selectedNeedsKey = selectedProvider ? providerRequiresApiKey(selectedProvider, meta.providerMeta) : true
  const originChangedWarning = Boolean(
    selectedProvider &&
      selectedHasSecret &&
      hasEndpointOriginChanged(savedUrls[selectedProvider.id], selectedProvider.baseUrl),
  )

  return (
    <div className="settings-layout">
      <aside className="settings-nav" aria-label="设置导航">
        <div className="settings-brand">
          <small>瞬墨 · SnapInk</small>
          <h1>设置中心</h1>
        </div>
        <button
          type="button"
          className="nav-item"
          aria-current={tab === 'models' ? 'page' : undefined}
          onClick={() => setTab('models')}
        >
          <ToolIcon name="sparkles" />
          <span>大模型引擎</span>
        </button>
        <button
          type="button"
          className="nav-item"
          aria-current={tab === 'general' ? 'page' : undefined}
          onClick={() => setTab('general')}
        >
          <ToolIcon name="keyboard" />
          <span>快捷键与通用</span>
        </button>
        <div className="settings-nav-foot">
          <div>SnapInk（瞬墨）v0.1.0 · MIT</div>
          <div>{isTauri() ? '系统凭据库加密保护' : '浏览器预览模式'}</div>
        </div>
      </aside>

      <main className="settings-main">
        {shortcutConflict && (
          <div className="settings-section" style={{ marginBottom: 14 }}>
            <div className="alert-banner" role="alert">
              <span className="alert-banner-main">
                <ToolIcon name="alert" />
                <span>{shortcutConflict}</span>
              </span>
              <span className="alert-banner-actions">
                {tab !== 'general' && (
                  <button type="button" className="btn" onClick={() => setTab('general')}>
                    前往修改快捷键
                  </button>
                )}
                <button type="button" className="btn ghost" onClick={() => setShortcutConflict(null)}>
                  忽略
                </button>
              </span>
            </div>
          </div>
        )}
        {tab === 'models' ? (
          <div className="settings-section">
            <div className="section-head">
              <div>
                <h2>大模型引擎</h2>
                <p>配置 OpenAI 兼容模型提供方，密钥按提供方与域名绑定并加密写入系统凭据库。</p>
              </div>
            </div>

            <section className="settings-card glass">
              <div className="card-title-row">
                <h3 className="card-title">模型槽位分配</h3>
                <span className="badge accent">文本 / 视觉独立槽</span>
              </div>
              <div className="slot-grid">
                <div className="field">
                  <label htmlFor="slot-text">文本翻译模型槽</label>
                  <select
                    id="slot-text"
                    className="ui-select"
                    value={config.activeId ?? ''}
                    onChange={(event) => void handleSlotChange('text', event.target.value || null)}
                  >
                    {config.providers.map((provider) => (
                      <option key={provider.id} value={provider.id}>
                        {inferProviderLabel(provider, meta.providerMeta)} · {provider.model}
                      </option>
                    ))}
                  </select>
                  <span className="field-hint">用于输入翻译浮窗与划词/OCR 文本翻译</span>
                </div>

                <div className="field">
                  <label htmlFor="slot-vlm">视觉模型 (VLM) 槽</label>
                  <select
                    id="slot-vlm"
                    className="ui-select"
                    value={config.visionId ?? ''}
                    onChange={(event) => void handleSlotChange('vlm', event.target.value || null)}
                  >
                    <option value="">未单独指定（跟随文本槽）</option>
                    {config.providers.map((provider) => (
                      <option key={provider.id} value={provider.id}>
                        {inferProviderLabel(provider, meta.providerMeta)} · {provider.visionModel || provider.model}
                      </option>
                    ))}
                  </select>
                  <span className="field-hint">用于 Phase 4 截屏视觉直译（优先使用该提供方的 Vision Model）</span>
                </div>

                <div className="field">
                  <label htmlFor="default-target-lang">默认目标语言</label>
                  <select
                    id="default-target-lang"
                    className="ui-select"
                    value={normalizeTargetLanguage(config.targetLanguage)}
                    onChange={(event) => void handleDefaultTargetChange(event.target.value)}
                  >
                    {TARGET_LANGUAGES.map((lang) => (
                      <option key={lang.code} value={lang.code}>{lang.label}</option>
                    ))}
                  </select>
                  <span className="field-hint">翻译浮窗启动时的默认译文语种</span>
                </div>
              </div>
            </section>

            <section className="settings-card glass">
              <div className="card-title-row">
                <h3 className="card-title">一键新增预设供应商</h3>
                <span className="field-hint">点击快速添加到配置列表</span>
              </div>
              <div className="preset-grid">
                {PROVIDER_PRESETS.map((preset) => (
                  <button
                    key={preset.key}
                    type="button"
                    className="preset-chip"
                    title={preset.hint}
                    onClick={() => addPreset(preset)}
                  >
                    <ToolIcon name="plus" />
                    <span>{preset.label}</span>
                  </button>
                ))}
              </div>
            </section>

            <section className="settings-card glass">
              <div className="card-title-row">
                <h3 className="card-title">提供方配置与连通性测试</h3>
                {selectedProvider && (
                  <span className={`badge ${selectedHasSecret ? 'ok' : selectedNeedsKey ? 'warn' : 'muted'}`}>
                    {selectedHasSecret
                      ? '已加密存至系统凭据库'
                      : selectedNeedsKey
                        ? '未配置'
                        : '本地免密钥'}
                  </span>
                )}
              </div>

              <div className="provider-workspace">
                <div className="provider-list" role="listbox" aria-label="已配置模型列表">
                  {config.providers.map((provider) => {
                    const active = selectedProvider?.id === provider.id
                    const hasKey = Boolean(secretStatus[provider.id])
                    const needsKey = providerRequiresApiKey(provider, meta.providerMeta)
                    return (
                      <button
                        key={provider.id}
                        type="button"
                        role="option"
                        aria-selected={active}
                        className="provider-item"
                        onClick={() => selectProvider(provider.id)}
                      >
                        <div className="provider-item-top">
                          <span>{inferProviderLabel(provider, meta.providerMeta)}</span>
                          <span className={`badge ${hasKey ? 'ok' : needsKey ? 'warn' : 'muted'}`}>
                            {hasKey ? '已存' : needsKey ? '待填' : '本地'}
                          </span>
                        </div>
                        <span className="provider-item-sub">{provider.model || '未填模型'}</span>
                      </button>
                    )
                  })}
                </div>

                {selectedProvider && (
                  <div className="provider-editor">
                    <div className="field">
                      <label htmlFor="provider-label">显示名称</label>
                      <input
                        id="provider-label"
                        className="ui-input"
                        value={meta.providerMeta[selectedProvider.id]?.label ?? inferProviderLabel(selectedProvider, meta.providerMeta)}
                        placeholder="如 DeepSeek / Qwen-VL"
                        onChange={(event) => {
                          const value = event.target.value
                          updateExtended((prev) => ({
                            ...prev,
                            providerMeta: {
                              ...prev.providerMeta,
                              [selectedProvider.id]: {
                                ...prev.providerMeta[selectedProvider.id],
                                label: value,
                              },
                            },
                          }))
                        }}
                      />
                    </div>

                    <div className="field">
                      <label htmlFor="provider-base-url">Base URL</label>
                      <input
                        id="provider-base-url"
                        className="ui-input"
                        value={selectedProvider.baseUrl}
                        placeholder="https://api.deepseek.com/v1"
                        onChange={(event) => patchSelectedProvider({ baseUrl: event.target.value })}
                      />
                      {originChangedWarning && (
                        <div className="alert-banner" role="alert">
                          <ToolIcon name="alert" />
                          <span>检测到 Base URL 域名已变更，后端密钥按提供方与域名绑定，保存后需重新输入 API Key。</span>
                        </div>
                      )}
                    </div>

                    <div className="slot-grid">
                      <div className="field">
                        <label htmlFor="provider-model">文本 Model</label>
                        <input
                          id="provider-model"
                          className="ui-input"
                          value={selectedProvider.model}
                          placeholder="deepseek-chat"
                          onChange={(event) => patchSelectedProvider({ model: event.target.value })}
                        />
                      </div>

                      <div className="field">
                        <label htmlFor="provider-vision-model">视觉 Model（可选）</label>
                        <input
                          id="provider-vision-model"
                          className="ui-input"
                          value={selectedProvider.visionModel ?? ''}
                          placeholder="如 qwen-vl-max / glm-4v-flash"
                          onChange={(event) =>
                            patchSelectedProvider({ visionModel: event.target.value || null })
                          }
                        />
                      </div>
                    </div>

                    <div className="field">
                      <div className="field-label-row">
                        <label htmlFor="provider-api-key">API Key</label>
                        <span className={`badge ${selectedHasSecret && !originChangedWarning ? 'ok' : selectedNeedsKey ? 'warn' : 'muted'}`}>
                          {originChangedWarning
                            ? '域名已变更 · 需重填密钥'
                            : selectedHasSecret
                              ? '已加密存至系统凭据库'
                              : selectedNeedsKey
                                ? '未配置'
                                : '本地模型可选'}
                        </span>
                      </div>
                      <div className="secret-row">
                        <input
                          id="provider-api-key"
                          className="ui-input"
                          type={showKeyDraft ? 'text' : 'password'}
                          autoComplete="new-password"
                          value={apiKeyDraft}
                          placeholder={
                            originChangedWarning
                              ? 'Base URL 域名已变更，请输入新域名对应的 API Key'
                              : selectedHasSecret
                                ? '已安全保存（不明文回显），输入新密钥可覆盖'
                                : selectedNeedsKey
                                  ? '输入 API Key（保存后加密写入系统凭据库）'
                                  : '本地 Ollama 通常无需填写'
                          }
                          onChange={(event) => setApiKeyDraft(event.target.value)}
                        />
                        <button
                          type="button"
                          className="btn"
                          aria-label={showKeyDraft ? '隐藏输入' : '显示当前输入'}
                          onClick={() => setShowKeyDraft((value) => !value)}
                        >
                          <ToolIcon name={showKeyDraft ? 'eye-off' : 'eye'} />
                        </button>
                        {selectedHasSecret && (
                          <button
                            type="button"
                            className="btn danger"
                            title="从系统凭据库删除已保存的 API Key"
                            onClick={() => void handleDeleteSecret()}
                          >
                            清除密钥
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="field">
                      <div className="field-label-row">
                        <label htmlFor="system-prompt">自定义翻译系统 Prompt</label>
                        <button
                          type="button"
                          className="btn ghost"
                          onClick={() => setConfig((prev) => ({ ...prev, systemPrompt: DEFAULT_SYSTEM_PROMPT }))}
                        >
                          填入推荐模板
                        </button>
                      </div>
                      <textarea
                        id="system-prompt"
                        className="ui-textarea"
                        value={config.systemPrompt ?? ''}
                        placeholder={DEFAULT_SYSTEM_PROMPT}
                        onChange={(event) =>
                          setConfig((prev) => ({ ...prev, systemPrompt: event.target.value }))
                        }
                      />
                    </div>

                    <div className="action-row">
                      <button
                        type="button"
                        className="btn primary"
                        disabled={savingProvider}
                        onClick={() => void persistConfigAndSecret(true)}
                      >
                        <ToolIcon name="save" />
                        <span>{savingProvider ? '保存中…' : '保存配置'}</span>
                      </button>

                      <button
                        type="button"
                        className="btn"
                        disabled={testResult.status === 'testing' || savingProvider}
                        onClick={() => void handleTestConnection()}
                      >
                        <ToolIcon name="sparkles" />
                        <span>{testResult.status === 'testing' ? '测试连接中…' : '测试连接'}</span>
                      </button>

                      <button
                        type="button"
                        className="btn danger"
                        disabled={config.providers.length <= 1}
                        onClick={() => void handleRemoveProvider()}
                      >
                        <ToolIcon name="clear" />
                        <span>删除</span>
                      </button>

                      {testResult.status === 'ok' && (
                        <span className="badge ok">
                          <ToolIcon name="check" />
                          <span>连接成功 · {testResult.latencyMs} ms</span>
                        </span>
                      )}
                      {testResult.status === 'error' && (
                        <span className="badge error" title="请检查 Base URL（远程需 HTTPS）、Model 名称与 API Key">
                          <ToolIcon name="alert" />
                          <span>{testResult.message}</span>
                        </span>
                      )}
                    </div>
                    {testResult.status === 'error' && (
                      <span className="field-hint">
                        排查建议：确认 Base URL 可访问（远程服务需 HTTPS）、Model 名称正确，且已填写有效 API Key。
                      </span>
                    )}
                  </div>
                )}
              </div>
            </section>
          </div>
        ) : (
          <div className="settings-section">
            <div className="section-head">
              <div>
                <h2>快捷键与通用</h2>
                <p>自定义全局热键、外观主题与开机启动行为。</p>
              </div>
            </div>

            <section className="settings-card glass">
              <div className="card-title-row">
                <h3 className="card-title">全局快捷键</h3>
                <span className="field-hint">点击「修改」后按下新组合键，按 Esc 取消录入</span>
              </div>

              <div className="shortcut-list">
                {ACTION_META.map(({ action, label, defaultAccelerator }) => {
                  const current =
                    settings.shortcuts.find((item) => item.action === action)?.accelerator ?? defaultAccelerator
                  const recording = recordingAction === action
                  return (
                    <div key={action} className="shortcut-row">
                      <div>
                        <div className="shortcut-name">{label}</div>
                        <span className="field-hint">默认 {defaultAccelerator}</span>
                      </div>
                      <div className="shortcut-controls">
                        <span className={`kbd-pill${recording ? ' recording' : ''}`}>
                          {recording ? '请按下快捷键…' : current}
                        </span>
                        <button
                          type="button"
                          className="btn"
                          onClick={() => setRecordingAction(recording ? null : action)}
                        >
                          {recording ? '取消' : '修改'}
                        </button>
                      </div>
                    </div>
                  )
                })}
              </div>
            </section>

            <section className="settings-card glass">
              <h3 className="card-title">外观与启动</h3>

              <div className="setting-row">
                <div>
                  <div className="shortcut-name">主题模式</div>
                  <span className="field-hint">持久化至配置并实时同步至所有毛玻璃窗口</span>
                </div>
                <div className="segmented" role="group" aria-label="主题模式">
                  <button
                    type="button"
                    aria-pressed={theme === 'system'}
                    onClick={() => void handleThemeChange('system')}
                  >
                    <ToolIcon name="monitor" />
                    <span>跟随系统</span>
                  </button>
                  <button
                    type="button"
                    aria-pressed={theme === 'light'}
                    onClick={() => void handleThemeChange('light')}
                  >
                    <ToolIcon name="sun" />
                    <span>浅色</span>
                  </button>
                  <button
                    type="button"
                    aria-pressed={theme === 'dark'}
                    onClick={() => void handleThemeChange('dark')}
                  >
                    <ToolIcon name="moon" />
                    <span>深色</span>
                  </button>
                </div>
              </div>

              <div className="setting-row">
                <div>
                  <div className="shortcut-name">开机静默自启</div>
                  <span className="field-hint">登录系统时自动驻留托盘，不弹出主窗口</span>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={settings.autostart}
                  aria-label="开机静默自启"
                  className="toggle-switch"
                  onClick={() => void handleAutostartToggle()}
                >
                  <i />
                </button>
              </div>

              <div className="field">
                <label htmlFor="save-dir">默认截图保存目录（留空使用系统 图片/SnapInk）</label>
                <div className="secret-row">
                  <input
                    id="save-dir"
                    className="ui-input"
                    value={saveDirDraft}
                    placeholder="默认：图片/SnapInk"
                    onChange={(event) => setSaveDirDraft(event.target.value)}
                  />
                  <button type="button" className="btn" onClick={() => void handleSavePreferences()}>
                    保存目录
                  </button>
                </div>
              </div>
            </section>

            <section className="settings-card glass">
              <div className="card-title-row">
                <h3 className="card-title">离线 OCR 模型</h3>
                <span
                  className={`badge ${
                    ocrModel.state === 'ready'
                      ? 'ok'
                      : ocrModel.state === 'downloading'
                        ? 'accent'
                        : ocrModel.state === 'failed'
                          ? 'error'
                          : 'warn'
                  }`}
                >
                  {ocrModel.state === 'ready'
                    ? '已下载 · 本地就绪'
                    : ocrModel.state === 'downloading'
                      ? `下载中 ${Math.round(ocrModel.progress * 100)}%`
                      : ocrModel.state === 'failed'
                        ? '下载失败'
                        : '未下载'}
                </span>
              </div>

              <p className="card-desc">
                完全离线运行的本地文字识别引擎，支持中英日韩多语种识别。空闲自动释放内存：识别完成并在空闲超时后自动卸载推理权重，不常驻占用系统内存。
              </p>

              {ocrModel.state === 'downloading' && (
                <>
                  <div className="progress-track">
                    <div
                      className="progress-fill"
                      style={{ width: `${Math.round(ocrModel.progress * 100)}%` }}
                    />
                  </div>
                  <div className="ocr-progress-meta">
                    <span>正在下载模型文件… {Math.round(ocrModel.progress * 100)}%</span>
                    <span>
                      {ocrModel.downloadedBytes
                        ? `${formatBytes(ocrModel.downloadedBytes)} / ${formatBytes(ocrModel.totalBytes)}`
                        : ''}
                    </span>
                  </div>
                </>
              )}

              {ocrModel.state === 'ready' && (
                <div className="slot-grid">
                  <div className="field">
                    <label>模型版本与文件</label>
                    <span className="field-hint">
                      {ocrModel.version || 'PP-OCRv4'}
                      {ocrModel.files && ocrModel.files.length > 0 ? ` (${ocrModel.files.join(' · ')})` : ''}
                    </span>
                  </div>
                  <div className="field">
                    <label>本地模型路径</label>
                    <span className="field-hint">{ocrModel.modelDir || ocrModel.dir || '应用数据目录 / models / ocr'}</span>
                  </div>
                  <div className="field">
                    <label>磁盘占用</label>
                    <span className="field-hint">{formatBytes(ocrModel.sizeBytes ?? ocrModel.totalBytes)}</span>
                  </div>
                </div>
              )}

              {ocrModel.state === 'failed' && ocrModel.error && (
                <div className="alert-banner" role="alert">
                  <ToolIcon name="alert" />
                  <span>{ocrModel.error}</span>
                </div>
              )}

              <div className="action-row">
                {ocrModel.state === 'downloading' ? (
                  <button type="button" className="btn danger" onClick={() => void handleCancelOcrDownload()}>
                    <ToolIcon name="stop" />
                    <span>取消下载</span>
                  </button>
                ) : ocrModel.state === 'ready' ? (
                  <button
                    type="button"
                    className="btn danger"
                    disabled={ocrBusy}
                    onClick={() => void handleDeleteOcrModel()}
                  >
                    <ToolIcon name="clear" />
                    <span>删除本地模型释放空间</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn primary"
                    disabled={ocrBusy}
                    onClick={() => void handleStartOcrDownload()}
                  >
                    <ToolIcon name="download" />
                    <span>{isModelMissing(ocrModel.state) ? '一键下载离线 OCR 模型' : '重新下载模型'}</span>
                  </button>
                )}
              </div>
            </section>

            <section className="settings-card glass" aria-label="关于瞬墨">
              <div className="about-meta-row">
                <div className="about-title">
                  <span>SnapInk（瞬墨）v0.1.0</span>
                  <span className="badge accent">MIT 开源许可</span>
                </div>
                <span className="field-hint">Tauri 2 · React 19 · 本地离线 PP-OCRv4</span>
              </div>
              <p className="card-desc">
                开源轻量级桌面效率工具，集成截屏贴图、Epic Pen 实时屏幕批注、离线 OCR 识字与流式 AI 翻译。所有 API Key 仅加密写入系统凭据库，离线 OCR 全程本地推理且空闲自动释放内存。
              </p>
            </section>
          </div>
        )}
      </main>

      {toast && <div className="toast glass">{toast}</div>}
    </div>
  )
}
