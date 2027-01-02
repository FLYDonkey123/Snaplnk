import { useShortcutRecorder } from '../components/useShortcutRecorder'
import { useEffect, useMemo, useRef, useState } from 'react'
import { AboutSettings } from '../components/AboutSettings'
import { OnboardingModal } from '../components/OnboardingModal'
import { orderedTools, type CaptureId, type ToolOrders } from '../engine/configModel'
import { ToolIcon } from '../components/icons'
import {
  ACTION_META,
  applyThemeMode,
  buildUnifiedTranslatorOptions,
  createProviderFromPreset,
  createSettingsSnapshots,
  decodeTranslatorValue,
  DEFAULT_CONFIG,
  DEFAULT_SETTINGS,
  DEFAULT_SYSTEM_PROMPT,
  encodeTranslatorValue,
  canonicalModel, canDisableThinking, extraError, modelCandidates,
  getTraditionalPreset,
  getTranslatorDisplayName,
  hasEndpointOriginChanged,
  inferProviderLabel,
  mergeTraditionalEngines,
  onboardingStorageFailure,
  PROVIDER_PRESETS,
  providerRequiresApiKey,
  readExtendedMeta,
  readThemeMode,
  resolveActiveTranslator,
  sanitizeActiveTranslator,
  saveExtendedMeta,
  saveThemeMode,
  shouldShowOnboarding,
  TRADITIONAL_ENGINE_PRESETS,
  type ActiveTranslator,
  type AppConfig,
  type AppSettings,
  type ExtendedConfigMeta,
  type ModelProvider,
  type ProviderPreset,
  type SettingsUpdateInput,
  type ThemeMode,
  type TraditionalEngineConfig,
  type TraditionalEnginePreset,
} from '../engine/configModel'
import { TARGET_LANGUAGES, normalizeTargetLanguage } from '../engine/translateSession'
import { SNAPINK_NAME } from '../engine/updaterSession'
import {
  applyProfileDownloadProgress,
  createDefaultOcrModelInfo,
  createDefaultOcrModelMap,
  formatBytes,
  isModelMissing,
  normalizeOcrProfile,
  OCR_PROFILE_META,
  OCR_PROFILES,
  type OcrModelInfo,
  type OcrProfile,
} from '../engine/ocrSession'
import {
  deleteSecret,
  getConfig,
  getSettings,
  hasSecret,
  saveConfig, saveBubbleOpacity, saveToolOrder,
  setAutostart,
  setSecret,
  subscribeSettingsEvents,
  testLlmConnection,
  updateSettings,
  listModels,
} from '../ipc/config'
import {
  cancelOcrModelDownload,
  deleteOcrModel,
  getOcrModelStatus,
  startOcrModelDownload,
  subscribeOcrDownloadProgress,
} from '../ipc/ocr'
import { call, errorText, isTauri } from '../ipc/client'
import type { Action } from '../types/ipc'

type NavTab = 'models' | 'general' | 'about'
type EngineSubTab = 'traditional' | 'llm'

interface TestResult {
  status: 'idle' | 'testing' | 'ok' | 'error'
  latencyMs?: number
  message?: string
}

function OrderList<T extends CaptureId>({ title, order, defaults, onChange }: {
  title: string
  order: T[]
  defaults: T[]
  onChange: (order: T[]) => void
}) {
  const [target, setTarget] = useState<number | null>(null)
  function move(from: number, to: number) {
    if (to === from || to < 0 || to >= order.length) return
    const next = [...order]
    next.splice(to, 0, ...next.splice(from, 1))
    onChange(next)
  }

  // Pointer capture also works when WebView2 intercepts native HTML file drops.
  function destination(list: HTMLElement, x: number, y: number) {
    const row = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-position]')
    return row && list.contains(row) ? Number(row.dataset.position) : null
  }

  return (
    <div className="order-list" role="group" aria-label={title}>
      <div className="card-title-row">
        <strong>{title}</strong>
        <button type="button" className="btn" onClick={() => onChange([...defaults])}>恢复默认</button>
      </div>
      {orderedTools(order).map(({ id, label, keyHint }, i) => (
        <div key={id} className="order-row" data-position={i} data-tool={id}
          data-target={target === i}
          onPointerDown={e => {
            if (e.button !== 0 || (e.target as Element).closest('button')) return
            e.currentTarget.setPointerCapture(e.pointerId)
          }}
          onPointerMove={e => {
            if (e.currentTarget.hasPointerCapture(e.pointerId)) {
              setTarget(destination(e.currentTarget.parentElement!, e.clientX, e.clientY))
            }
          }}
          onPointerUp={e => {
            if (!e.currentTarget.hasPointerCapture(e.pointerId)) return
            const to = destination(e.currentTarget.parentElement!, e.clientX, e.clientY)
            setTarget(null)
            if (to !== null) move(i, to)
          }}
          onLostPointerCapture={() => setTarget(null)}>
          <span aria-hidden="true">⠿</span>
          <kbd title={keyHint || '无数字键'}>{keyHint || '—'}</kbd>
          <ToolIcon name={id} />
          <span className="order-name">{label}</span>
          <button type="button" className="btn" disabled={!i} aria-label={label + '上移'}
            onClick={() => move(i, i - 1)}>上移</button>
          <button type="button" className="btn" disabled={i === order.length - 1} aria-label={label + '下移'}
            onClick={() => move(i, i + 1)}>下移</button>
        </div>
      ))}
    </div>
  )
}

export function SettingsView() {
  const orderWrites = useRef(Promise.resolve())
  function changeOrder<K extends keyof ToolOrders>(key: K, order: ToolOrders[K]) {
    setConfig(prev => ({ ...prev, [key]: order }))
    orderWrites.current = orderWrites.current.then(() => saveToolOrder(key, order)).catch(async error => {
      notify('保存工具顺序失败：' + errorText(error))
      const saved = await getConfig().catch(() => null)
      if (saved) setConfig(prev => prev[key] === order ? { ...prev, [key]: saved[key] } : prev)
    })
  }

  const opacityWrites = useRef(Promise.resolve())
  const [tab, setTab] = useState<NavTab>('models')
  const mainRef = useRef<HTMLElement>(null)
  const [engineTab, setEngineTab] = useState<EngineSubTab>('traditional')
  const [config, setConfig] = useState<AppConfig>(() => structuredClone(DEFAULT_CONFIG))
  const [meta, setMeta] = useState<ExtendedConfigMeta>(() => readExtendedMeta())
  const [settings, setSettings] = useState<AppSettings>(() => structuredClone(DEFAULT_SETTINGS))
  const [settingsLoaded, setSettingsLoaded] = useState(false)
  const [previewReadFailed, setPreviewReadFailed] = useState(false)
  const [onboardingDismissed, setOnboardingDismissed] = useState(false)
  const [manualOnboardingOpen, setManualOnboardingOpen] = useState(false)
  const [onboardingError, setOnboardingError] = useState<string | null>(null)
  const [theme, setTheme] = useState<ThemeMode>(() => readThemeMode())
  const [beginSnapshot] = useState(() => createSettingsSnapshots((next) => {
    setSettings(next)
    if (next.theme) {
      setTheme(next.theme)
      applyThemeMode(next.theme)
    }
  }))
  const [selectedId, setSelectedId] = useState<string>(DEFAULT_CONFIG.providers[0]?.id ?? '')
  const [secretStatus, setSecretStatus] = useState<Record<string, boolean>>({})
  const [savedUrls, setSavedUrls] = useState<Record<string, string>>({})
  const [apiKeyDraft, setApiKeyDraft] = useState('')
  const [showKeyDraft, setShowKeyDraft] = useState(false)
  const [savingProvider, setSavingProvider] = useState(false)
  const [testResult, setTestResult] = useState<TestResult>({ status: 'idle' })

  // Traditional engine drafts & per-engine states
  const [engineSecretDrafts, setEngineSecretDrafts] = useState<Record<string, string>>({})
  const [engineShowSecret, setEngineShowSecret] = useState<Record<string, boolean>>({})
  const [engineSaving, setEngineSaving] = useState<Record<string, boolean>>({})
  const [engineTestResults, setEngineTestResults] = useState<Record<string, TestResult>>({})

  const [fetched, setFetched] = useState<Record<string, string[]>>({})
  const [fetching, setFetching] = useState(false)
  const [saveDirDraft, setSaveDirDraft] = useState('')
  const [ocrModels, setOcrModels] = useState<Record<OcrProfile, OcrModelInfo>>(createDefaultOcrModelMap)
  const [ocrBusyMap, setOcrBusyMap] = useState<Record<OcrProfile, boolean>>({ mobile: false, server: false })
  const activeOcrProfileRef = useRef<OcrProfile>('mobile')
  const [toast, setToast] = useState<string | null>(null)
  const toastTimerRef = useRef<number | null>(null)

  useEffect(() => {
    mainRef.current?.scrollTo(0, 0)
  }, [tab])

  // An unrelated settings:changed event must not erase an unsaved directory.
  useEffect(() => {
    setSaveDirDraft(settings.saveDirectory ?? '')
  }, [settings.saveDirectory])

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

  async function syncSettings(patch?: SettingsUpdateInput): Promise<AppSettings> {
    const commit = beginSnapshot(patch)
    const next = await (patch ? updateSettings(patch) : getSettings())
    return commit(next)
  }

  async function refreshSecrets(providers: readonly ModelProvider[], alive: () => boolean) {
    const traditionalSecretIds = TRADITIONAL_ENGINE_PRESETS
      .map((preset) => preset.secretProviderId)
      .filter((id): id is string => Boolean(id))

    const allIds = [...providers.map((p) => p.id), ...traditionalSecretIds]
    const entries = await Promise.all(
      allIds.map(async (id) => {
        try {
          return [id, await hasSecret(id)] as const
        } catch {
          return [id, false] as const
        }
      }),
    )
    if (!alive()) return
    setSecretStatus(Object.fromEntries(entries))
  }

  useEffect(() => {
    let alive = true
    const isAlive = () => alive
    const refreshSettings = async () => {
      const commit = beginSnapshot()
      try {
        const snapshot = await getSettings()
        if (alive) commit(snapshot)
      } catch (error) {
        if (!alive) return
        if (!isTauri()) setPreviewReadFailed(true)
        notify(`读取通用设置失败：${errorText(error)}`)
      }
    }

    void (async () => {
      try {
        const loadedConfig = await getConfig()
        if (!alive) return
        const providers =
          loadedConfig.providers.length > 0
            ? loadedConfig.providers
            : structuredClone(DEFAULT_CONFIG.providers)
        const engines = mergeTraditionalEngines(loadedConfig.engines)
        const normalized: AppConfig = {
          providers,
          activeId: loadedConfig.activeId ?? providers[0]?.id ?? null,
          visionId: loadedConfig.visionId ?? null,
          targetLanguage: normalizeTargetLanguage(loadedConfig.targetLanguage),
          systemPrompt: loadedConfig.systemPrompt ?? '',
          engines,
          activeTranslator: loadedConfig.activeTranslator ?? null,
          captureToolOrder: loadedConfig.captureToolOrder,
          annotationToolOrder: loadedConfig.annotationToolOrder,
          bubbleOpacity: loadedConfig.bubbleOpacity,
          ocrProfile: normalizeOcrProfile(loadedConfig.ocrProfile),
        }
        activeOcrProfileRef.current = normalized.ocrProfile
        setConfig(normalized)
        setSavedUrls(snapshotUrls(providers))
        setSelectedId((prev) =>
          providers.some((p) => p.id === prev) ? prev : (normalized.activeId ?? providers[0]?.id ?? ''),
        )
        await refreshSecrets(providers, isAlive)
      } catch (error) {
        if (alive) notify(`读取翻译引擎配置失败：${errorText(error)}`)
      }

      if (!alive) return
      await refreshSettings()
      if (!alive) return
      setSettingsLoaded(true)

      try {
        const [mobileStatus, serverStatus] = await Promise.all([
          getOcrModelStatus('mobile').catch(() => createDefaultOcrModelInfo('mobile')),
          getOcrModelStatus('server').catch(() => createDefaultOcrModelInfo('server')),
        ])
        if (alive) {
          setOcrModels({ mobile: mobileStatus, server: serverStatus })
        }
      } catch {
        // Keep default status
      }
    })()

    const unsubscribe = subscribeSettingsEvents({
      // Broadcast snapshots have no revision and may themselves arrive late.
      onSettingsChanged: () => { if (alive) { void refreshSettings(); void recorder.refresh() } },
      onShortcutConflict: () => { if (alive) void recorder.refresh() },
    })

    const unsubscribeOcr = subscribeOcrDownloadProgress((update) => {
      if (!alive) return
      const targetProfile = update.profile ? normalizeOcrProfile(update.profile) : activeOcrProfileRef.current
      setOcrModels((prev) => {
        const prevSlot = prev[targetProfile]
        const nextMap = applyProfileDownloadProgress(prev, update, targetProfile)
        if (nextMap[targetProfile].state === 'ready' && prevSlot.state !== 'ready') {
          void getOcrModelStatus(targetProfile)
            .then((fresh) => {
              if (alive) setOcrModels((curr) => ({ ...curr, [targetProfile]: fresh }))
            })
            .catch(() => {})
        }
        return nextMap
      })
    })

    return () => {
      alive = false
      unsubscribe()
      unsubscribeOcr()
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current)
    }
  }, [])

  const selectedProvider = useMemo(
    () => config.providers.find((item) => item.id === selectedId) ?? config.providers[0] ?? null,
    [config.providers, selectedId],
  )

  const activeTranslator = useMemo(
    () => resolveActiveTranslator(config, secretStatus, meta.providerMeta),
    [config, secretStatus, meta.providerMeta],
  )

  const unifiedOptions = useMemo(
    () => buildUnifiedTranslatorOptions(config, meta.providerMeta, secretStatus),
    [config, meta.providerMeta, secretStatus],
  )

  const activeSummary = useMemo(
    () => getTranslatorDisplayName(activeTranslator, config, meta.providerMeta),
    [activeTranslator, config, meta.providerMeta],
  )

  const onboardingOpen =
    manualOnboardingOpen ||
    (settingsLoaded &&
      !onboardingDismissed &&
      shouldShowOnboarding(settings, location.search, location.hash))

  const recorder = useShortcutRecorder(tab + String(onboardingOpen), notify)
  const { action: recordingAction, start: setRecordingAction, failure: shortcutConflict, report: setShortcutConflict, errors: conflictActions } = recorder
  const shortcuts = recorder.rows.length ? recorder.rows : settings.shortcuts
  const jsonError = extraError(selectedProvider?.extraBodyJson)
  const modelScope = selectedProvider ? JSON.stringify([selectedProvider.id, selectedProvider.baseUrl]) : ''
  async function fetchModels() {
    if (!selectedProvider || fetching) return
    setFetching(true)
    try {
      const ids = await listModels({ providerId: selectedProvider.id, baseUrl: selectedProvider.baseUrl.trim(), apiKey: apiKeyDraft.trim() || undefined })
      setFetched(prev => ({ ...prev, [modelScope]: ids }))
      notify('已获取 ' + ids.length + ' 个模型，请从候选列表选择')
    } catch (e) { notify(errorText(e) + '，仍可手动填写') }
    finally { setFetching(false) }
  }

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

  function patchEngine(engineId: string, patch: Partial<TraditionalEngineConfig>) {
    setConfig((prev) => ({
      ...prev,
      engines: mergeTraditionalEngines(prev.engines).map((item) =>
        item.id === engineId ? { ...item, ...patch } : item,
      ),
    }))
    setEngineTestResults((prev) => ({ ...prev, [engineId]: { status: 'idle' } }))
  }

  async function handleToggleEngineEnabled(engine: TraditionalEngineConfig) {
    const nextEnabled = !engine.enabled
    const nextEngines = mergeTraditionalEngines(config.engines).map((item) =>
      item.id === engine.id ? { ...item, enabled: nextEnabled } : item,
    )
    const nextTranslator = sanitizeActiveTranslator({
      ...config,
      engines: nextEngines,
      activeTranslator: config.activeTranslator,
    })
    const nextConfig: AppConfig = {
      ...config,
      engines: nextEngines,
      activeTranslator: nextTranslator,
    }
    setConfig(nextConfig)
    try {
      await saveConfig(nextConfig)
      const label = getTraditionalPreset(engine.id)?.label ?? engine.id
      notify(nextEnabled ? `已启用 ${label}` : `已停用 ${label}`)
    } catch (error) {
      setConfig(config)
      notify(errorText(error))
    }
  }

  async function handleSetActiveTranslator(target: ActiveTranslator, showToast = true) {
    if (target.kind === 'llm' && target.id !== selectedProvider?.id) selectProvider(target.id)
    const nextEngines =
      target.kind === 'traditional'
        ? mergeTraditionalEngines(config.engines).map((item) =>
            item.id === target.id ? { ...item, enabled: true } : item,
          )
        : config.engines

    const nextConfig: AppConfig = {
      ...config,
      engines: nextEngines,
      activeTranslator: target,
      ...(target.kind === 'llm' ? { activeId: target.id } : {}),
    }
    setConfig(nextConfig)
    try {
      await saveConfig(nextConfig)
      if (showToast) {
        const display = getTranslatorDisplayName(target, nextConfig, meta.providerMeta)
        notify(`已设默认翻译引擎：${display.label}`)
      }
    } catch (error) {
      setConfig(config)
      notify(errorText(error))
    }
  }

  async function handleSaveTraditionalEngine(preset: TraditionalEnginePreset) {
    const engine = config.engines.find((item) => item.id === preset.id)
    if (!engine) return
    setEngineSaving((prev) => ({ ...prev, [preset.id]: true }))
    try {
      const nextEngines = mergeTraditionalEngines(config.engines).map((item) =>
        item.id === preset.id
          ? {
              ...item,
              enabled: true,
              appId: item.appId?.trim() || null,
              region: preset.supportsRegion ? item.region?.trim() || preset.defaultRegion || null : item.region,
            }
          : item,
      )
      const nextConfig: AppConfig = { ...config, engines: nextEngines }
      await saveConfig(nextConfig)
      setConfig(nextConfig)

      const secretId = preset.secretProviderId
      const draft = (engineSecretDrafts[preset.id] ?? '').trim()
      if (secretId && draft) {
        await setSecret(secretId, draft)
        setEngineSecretDrafts((prev) => ({ ...prev, [preset.id]: '' }))
        setEngineShowSecret((prev) => ({ ...prev, [preset.id]: false }))
      }
      if (secretId) {
        const stored = await hasSecret(secretId)
        setSecretStatus((prev) => ({ ...prev, [secretId]: stored }))
      }
      notify(`${preset.label} 配置已保存`)
    } catch (error) {
      notify(errorText(error))
    } finally {
      setEngineSaving((prev) => ({ ...prev, [preset.id]: false }))
    }
  }

  async function handleDeleteTraditionalSecret(preset: TraditionalEnginePreset) {
    if (!preset.secretProviderId) return
    try {
      await deleteSecret(preset.secretProviderId)
      setSecretStatus((prev) => ({ ...prev, [preset.secretProviderId!]: false }))
      setEngineSecretDrafts((prev) => ({ ...prev, [preset.id]: '' }))
      notify(`已清除 ${preset.label} 密钥`)
    } catch (error) {
      notify(errorText(error))
    }
  }

  async function handleTestTraditionalEngine(preset: TraditionalEnginePreset) {
    const engine = config.engines.find((item) => item.id === preset.id)
    setEngineTestResults((prev) => ({ ...prev, [preset.id]: { status: 'testing' } }))
    try {
      const draftKey = (engineSecretDrafts[preset.id] ?? '').trim()
      const latencyMs = await testLlmConnection({
        providerId: preset.id,
        ...(engine?.appId?.trim() ? { appId: engine.appId.trim() } : {}),
        ...(preset.supportsRegion && engine?.region?.trim() ? { region: engine.region.trim() } : {}),
        ...(draftKey ? { apiKey: draftKey } : {}),
      })
      setEngineTestResults((prev) => ({ ...prev, [preset.id]: { status: 'ok', latencyMs } }))
    } catch (error) {
      setEngineTestResults((prev) => ({
        ...prev,
        [preset.id]: { status: 'error', message: errorText(error) },
      }))
    }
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
        disableThinking: selectedProvider.disableThinking ?? false,
        extraBodyJson: selectedProvider.extraBodyJson ?? '',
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
    const draftConfig: AppConfig = {
      ...config,
      providers: remaining,
      activeId: config.activeId === removedId ? fallbackId : config.activeId,
      visionId: config.visionId === removedId ? null : config.visionId,
      activeTranslator:
        config.activeTranslator?.kind === 'llm' && config.activeTranslator.id === removedId
          ? null
          : config.activeTranslator,
    }
    const nextConfig: AppConfig = {
      ...draftConfig,
      activeTranslator: sanitizeActiveTranslator(draftConfig),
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
    const editor = providerId ?? (slot === 'vlm' ? config.activeId : null)
    if (editor && editor !== selectedProvider?.id) selectProvider(editor)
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

  async function handleFinishOnboarding(action: 'capture' | 'tray' | 'skip') {
    setOnboardingError(null)
    const desktop = isTauri()
    let failure = previewReadFailed && !desktop && action === 'skip'
      ? onboardingStorageFailure(action, desktop, '无法读取浏览器设置')
      : null
    try {
      if (!failure) await syncSettings({ onboardingCompleted: true })
    } catch (error) {
      failure = onboardingStorageFailure(action, desktop, errorText(error))
    }
    if (failure && !failure.dismiss) {
      setOnboardingError(failure.message)
      notify(failure.message)
      return
    }
    setOnboardingDismissed(true)
    setManualOnboardingOpen(false)
    if (failure) {
      notify(failure.message)
      return
    }

    if (action === 'capture') {
      if (isTauri()) {
        try {
          await call('capture_start', { mode: 'capture', monitorId: null })
        } catch (error) {
          notify(`启动截屏失败：${errorText(error)}`)
        }
      } else {
        location.hash = '#capture'
      }
      return
    }

    if (action === 'tray') {
      notify('已完成引导，关闭设置窗口后瞬墨将静默驻留系统托盘')
    } else {
      notify('已跳过引导，可随时在「快捷键与通用」中重新查看')
    }
  }

  async function handleThemeChange(next: ThemeMode) {
    setTheme(next)
    saveThemeMode(next)
    try {
      await syncSettings({ theme: next })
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
      const updated = await syncSettings({ saveDirectory: saveDirDraft.trim() || null })
      setSaveDirDraft(updated.saveDirectory ?? '')
      notify('通用偏好已保存')
    } catch (error) {
      notify(errorText(error))
    }
  }

  async function handleSelectOcrProfile(profile: OcrProfile) {
    if (config.ocrProfile === profile) return
    const prevConfig = config
    const nextConfig: AppConfig = { ...config, ocrProfile: profile }
    activeOcrProfileRef.current = profile
    setConfig(nextConfig)
    try {
      await saveConfig(nextConfig)
      notify(`已切换离线 OCR 档位：${OCR_PROFILE_META[profile].label}`)
    } catch (error) {
      activeOcrProfileRef.current = prevConfig.ocrProfile
      setConfig(prevConfig)
      notify(errorText(error))
    }
  }

  async function handleStartOcrDownload(profile: OcrProfile) {
    activeOcrProfileRef.current = profile
    setOcrBusyMap((prev) => ({ ...prev, [profile]: true }))
    setOcrModels((prev) => ({
      ...prev,
      [profile]: { ...prev[profile], profile, state: 'downloading', progress: 0, error: null },
    }))
    try {
      await startOcrModelDownload(profile)
    } catch (error) {
      setOcrModels((prev) => ({
        ...prev,
        [profile]: { ...prev[profile], profile, state: 'failed', error: errorText(error) },
      }))
      notify(errorText(error))
    } finally {
      setOcrBusyMap((prev) => ({ ...prev, [profile]: false }))
    }
  }

  async function handleCancelOcrDownload(profile: OcrProfile) {
    try {
      await cancelOcrModelDownload(profile)
      const fresh = await getOcrModelStatus(profile).catch(() => createDefaultOcrModelInfo(profile))
      setOcrModels((prev) => ({ ...prev, [profile]: fresh }))
      notify(`已取消 ${OCR_PROFILE_META[profile].shortLabel} 离线 OCR 模型下载`)
    } catch (error) {
      notify(errorText(error))
    }
  }

  async function handleDeleteOcrModel(profile: OcrProfile) {
    setOcrBusyMap((prev) => ({ ...prev, [profile]: true }))
    try {
      await deleteOcrModel(profile)
      setOcrModels((prev) => ({ ...prev, [profile]: createDefaultOcrModelInfo(profile) }))
      notify(`已删除 ${OCR_PROFILE_META[profile].shortLabel} 模型并释放空间`)
    } catch (error) {
      notify(errorText(error))
    } finally {
      setOcrBusyMap((prev) => ({ ...prev, [profile]: false }))
    }
  }

  const selectedHasSecret = selectedProvider ? Boolean(secretStatus[selectedProvider.id]) : false
  const selectedNeedsKey = selectedProvider ? providerRequiresApiKey(selectedProvider, meta.providerMeta) : true
  const originChangedWarning = Boolean(
    selectedProvider &&
      selectedHasSecret &&
      hasEndpointOriginChanged(savedUrls[selectedProvider.id], selectedProvider.baseUrl),
  )

  const keylessPresets = TRADITIONAL_ENGINE_PRESETS.filter((item) => item.keyless)
  const apiPresets = TRADITIONAL_ENGINE_PRESETS.filter((item) => !item.keyless)

  const traditionalOptions = unifiedOptions.filter((opt) => opt.kind === 'traditional')
  const llmOptions = unifiedOptions.filter((opt) => opt.kind === 'llm')

  const renderTraditionalEngineCard = (preset: TraditionalEnginePreset) => {
    const engine = config.engines.find((item) => item.id === preset.id) ?? {
      id: preset.id,
      kind: preset.kind,
      enabled: preset.defaultEnabled,
      appId: null,
      region: preset.defaultRegion ?? null,
      customEndpoint: null,
    }
    const isDefault = activeTranslator.kind === 'traditional' && activeTranslator.id === preset.id
    const secretId = preset.secretProviderId
    const hasKey = preset.keyless || (secretId ? Boolean(secretStatus[secretId]) : false)
    const draftKey = engineSecretDrafts[preset.id] ?? ''
    const showSecret = Boolean(engineShowSecret[preset.id])
    const saving = Boolean(engineSaving[preset.id])
    const probe = engineTestResults[preset.id] ?? { status: 'idle' }

    return (
      <div
        key={preset.id}
        className={`mt-engine-card${isDefault ? ' is-default' : ''}${!engine.enabled ? ' is-disabled' : ''}`}
      >
        <div className="mt-engine-head">
          <div className="mt-engine-title-block">
            <div className="mt-engine-title-row">
              <span className="mt-engine-name">
                <ToolIcon name={preset.keyless ? 'bolt' : 'globe'} />
                <span>{preset.label}</span>
              </span>
              <span className={`badge ${preset.keyless ? 'ok' : 'accent'}`}>{preset.badge}</span>
              {isDefault && <span className="badge ok">当前默认</span>}
              {!preset.keyless && (
                <span className={`badge ${hasKey ? 'ok' : 'warn'}`}>
                  {hasKey ? '已加密存储' : '未配置密钥'}
                </span>
              )}
            </div>
            <div className="mt-engine-quota">{preset.freeQuota} · {preset.hint}</div>
          </div>

          <div className="mt-engine-head-actions">
            {!isDefault && (
              <button
                type="button"
                className="btn"
                onClick={() => void handleSetActiveTranslator({ kind: 'traditional', id: preset.id })}
              >
                设为默认
              </button>
            )}
            <button
              type="button"
              role="switch"
              aria-checked={engine.enabled}
              aria-label={`启用 ${preset.label}`}
              className="toggle-switch"
              onClick={() => void handleToggleEngineEnabled(engine)}
            >
              <i />
            </button>
          </div>
        </div>

        {!preset.keyless && (
          <div className="mt-engine-fields">
            <div className="slot-grid">
              {preset.requiresAppId && (
                <div className="field">
                  <label htmlFor={`mt-appid-${preset.id}`}>{preset.appIdLabel}</label>
                  <input
                    id={`mt-appid-${preset.id}`}
                    className="ui-input"
                    value={engine.appId ?? ''}
                    placeholder={preset.appIdPlaceholder}
                    onChange={(event) => patchEngine(preset.id, { appId: event.target.value })}
                  />
                </div>
              )}

              {preset.supportsRegion && preset.regionOptions && (
                <div className="field">
                  <label htmlFor={`mt-region-${preset.id}`}>服务地域 (Region)</label>
                  <select
                    id={`mt-region-${preset.id}`}
                    className="ui-select"
                    value={engine.region || preset.defaultRegion || 'ap-guangzhou'}
                    onChange={(event) => patchEngine(preset.id, { region: event.target.value })}
                  >
                    {preset.regionOptions.map((opt) => (
                      <option key={opt.value} value={opt.value}>{opt.label}</option>
                    ))}
                  </select>
                </div>
              )}
            </div>

            <div className="field">
              <div className="field-label-row">
                <label htmlFor={`mt-secret-${preset.id}`}>{preset.secretLabel}</label>
                <span className="field-hint">密钥经系统凭据库 DPAPI 加密存储，不明文回显</span>
              </div>
              <div className="secret-row">
                <input
                  id={`mt-secret-${preset.id}`}
                  className="ui-input"
                  type={showSecret ? 'text' : 'password'}
                  autoComplete="new-password"
                  value={draftKey}
                  placeholder={
                    hasKey
                      ? '已安全保存（不明文回显），输入新密钥可覆盖'
                      : preset.secretPlaceholder
                  }
                  onChange={(event) =>
                    setEngineSecretDrafts((prev) => ({ ...prev, [preset.id]: event.target.value }))
                  }
                />
                <button
                  type="button"
                  className="btn"
                  aria-label={showSecret ? '隐藏输入' : '显示当前输入'}
                  onClick={() =>
                    setEngineShowSecret((prev) => ({ ...prev, [preset.id]: !prev[preset.id] }))
                  }
                >
                  <ToolIcon name={showSecret ? 'eye-off' : 'eye'} />
                </button>
                {hasKey && (
                  <button
                    type="button"
                    className="btn danger"
                    onClick={() => void handleDeleteTraditionalSecret(preset)}
                  >
                    清除密钥
                  </button>
                )}
              </div>
            </div>
          </div>
        )}

        <div className="action-row">
          {!preset.keyless && (
            <button
              type="button"
              className="btn primary"
              disabled={saving}
              onClick={() => void handleSaveTraditionalEngine(preset)}
            >
              <ToolIcon name="save" />
              <span>{saving ? '保存中…' : '保存配置'}</span>
            </button>
          )}
          <button
            type="button"
            className="btn"
            disabled={probe.status === 'testing' || saving}
            onClick={() => void handleTestTraditionalEngine(preset)}
          >
            <ToolIcon name="bolt" />
            <span>{probe.status === 'testing' ? '测试连接中…' : '测试连接'}</span>
          </button>

          {probe.status === 'ok' && (
            <span className="badge ok">
              <ToolIcon name="check" />
              <span>连接成功 · {probe.latencyMs} ms</span>
            </span>
          )}
          {probe.status === 'error' && (
            <span className="badge error">
              <ToolIcon name="alert" />
              <span>{probe.message}</span>
            </span>
          )}
        </div>
      </div>
    )
  }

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
          <ToolIcon name="translate" />
          <span>翻译引擎</span>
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
        <button
          type="button"
          className="nav-item"
          aria-current={tab === 'about' ? 'page' : undefined}
          onClick={() => setTab('about')}
        >
          <ToolIcon name="info" />
          <span>关于与更新</span>
        </button>
        <div className="settings-nav-foot">
          <div>{SNAPINK_NAME} · MIT</div>
          <div>{isTauri() ? '系统凭据库加密保护' : '浏览器预览模式'}</div>
        </div>
      </aside>

      <main className="settings-main" ref={mainRef}>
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
                <h2>翻译引擎</h2>
                <p>免 Key 传统机翻装完即用，同时支持官方机翻 API 与 OpenAI 兼容大模型，密钥全部加密写入系统凭据库。</p>
              </div>
            </div>

            <section className="settings-card glass">
              <div className="card-title-row">
                <h3 className="card-title">当前默认翻译引擎</h3>
                <span className={`badge ${activeSummary.keyless ? 'ok' : 'accent'}`}>
                  {activeSummary.kindTag}
                </span>
              </div>
              <div className="slot-grid">
                <div className="field">
                  <label htmlFor="default-active-translator">默认文本与截屏翻译引擎</label>
                  <select
                    id="default-active-translator"
                    className="ui-select"
                    value={encodeTranslatorValue(activeTranslator)}
                    onChange={(event) => {
                      const parsed = decodeTranslatorValue(event.target.value)
                      if (parsed) void handleSetActiveTranslator(parsed)
                    }}
                  >
                    {traditionalOptions.length > 0 && (
                      <optgroup label="传统机翻引擎（极速/免 Key）">
                        {traditionalOptions.map((opt) => (
                          <option key={opt.value} value={opt.value}>{opt.label}</option>
                        ))}
                      </optgroup>
                    )}
                    {llmOptions.length > 0 && (
                      <optgroup label="大模型引擎（高质/流式）">
                        {llmOptions.map((opt) => (
                          <option key={opt.value} value={opt.value}>{opt.label}</option>
                        ))}
                      </optgroup>
                    )}
                  </select>
                  <span className="field-hint">未配置大模型 API Key 时默认回落免 Key 微软 Bing 翻译</span>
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
                  <span className="field-hint">输入翻译浮窗与截屏翻译默认目标语种</span>
                </div>
              </div>
            </section>

            <div className="engine-subtabs" role="tablist" aria-label="翻译引擎分组">
              <button
                type="button"
                role="tab"
                aria-selected={engineTab === 'traditional'}
                className="engine-subtab"
                onClick={() => setEngineTab('traditional')}
              >
                <ToolIcon name="bolt" />
                <span>传统机翻引擎（极速/免 Key）</span>
                <span className="badge ok">
                  {config.engines.filter((e) => e.enabled).length}/{TRADITIONAL_ENGINE_PRESETS.length} 启用
                </span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={engineTab === 'llm'}
                className="engine-subtab"
                onClick={() => setEngineTab('llm')}
              >
                <ToolIcon name="sparkles" />
                <span>大模型引擎（高质/流式）</span>
                <span className="badge muted">{config.providers.length} 个提供方</span>
              </button>
            </div>

            {engineTab === 'traditional' ? (
              <>
                <section className="settings-card glass">
                  <div className="card-title-row">
                    <h3 className="card-title">免 Key 开箱即用</h3>
                    <span className="badge ok">零配置 · 装完即译</span>
                  </div>
                  <div className="mt-engine-list">
                    {keylessPresets.map(renderTraditionalEngineCard)}
                  </div>
                </section>

                <section className="settings-card glass">
                  <div className="card-title-row">
                    <h3 className="card-title">官方 API 引擎</h3>
                    <span className="badge accent">系统凭据库 DPAPI 加密</span>
                  </div>
                  <p className="card-desc">
                    适合对稳定性或大额度有更高要求的场景，填写官方控制台申请的密钥即可直接启用。
                  </p>
                  <div className="mt-engine-list">
                    {apiPresets.map(renderTraditionalEngineCard)}
                  </div>
                </section>
              </>
            ) : (
              <>
                <section className="settings-card glass">
                  <div className="card-title-row">
                    <h3 className="card-title">大模型槽位分配</h3>
                    <span className="badge accent">文本 / 视觉独立槽</span>
                  </div>
                  <div className="slot-grid">
                    <div className="field">
                      <label htmlFor="slot-text">文本大模型槽</label>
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
                      <span className="field-hint">切换至大模型模式时优先使用的文本模型</span>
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
                      <span className="field-hint">用于截屏视觉直译（优先使用该提供方的 Vision Model）</span>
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
                        const isDefaultLlm =
                          activeTranslator.kind === 'llm' && activeTranslator.id === provider.id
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
                              <span className={`badge ${isDefaultLlm ? 'accent' : hasKey ? 'ok' : needsKey ? 'warn' : 'muted'}`}>
                                {isDefaultLlm ? '默认' : hasKey ? '已存' : needsKey ? '待填' : '本地'}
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
                              list="model-options"
                              id="provider-model"
                              className="ui-input"
                              value={selectedProvider.model}
                              placeholder="deepseek-flash / ep-… / qwen3:8b"
                              onChange={(event) => patchSelectedProvider({ model: event.target.value })}
                              onBlur={event => patchSelectedProvider({ model: canonicalModel(selectedProvider.baseUrl, event.target.value) })}
                            />
                          </div>

                          <div className="field">
                            <label htmlFor="provider-vision-model">视觉 Model（可选）</label>
                            <input
                              list="model-options"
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

                        <datalist id="model-options">
                          {[...new Set([...(fetched[modelScope] ?? []).map(name => canonicalModel(selectedProvider.baseUrl, name)), ...modelCandidates(selectedProvider)])].map(name =>
                            <option key={name} value={name} />)}
                        </datalist>
                        <div className="field">
                          <button type="button" className="btn" disabled={fetching} onClick={() => void fetchModels()}>
                            {fetching ? '获取中…' : '获取模型列表'}
                          </button>
                          <span className="field-hint">可手填模型名、方舟 ep-ID 或 Ollama 标签。获取列表使用当前服务地址与密钥。</span>
                          <label>
                            <input type="checkbox" disabled={!canDisableThinking(selectedProvider)}
                              checked={canDisableThinking(selectedProvider) && Boolean(selectedProvider.disableThinking)}
                              onChange={event => patchSelectedProvider({ disableThinking: event.target.checked })} />
                            关闭思考（翻译提速）
                          </label>
                          <span className="field-hint">{canDisableThinking(selectedProvider)
                            ? '仅对支持切换的模型生效，优先于附加参数中的同名字段。'
                            : '当前模型强制推理、不支持切换或接口能力未核实。'}</span>
                          <details>
                            <summary>自定义附加请求参数（JSON）</summary>
                            <textarea className="ui-input" rows={4} aria-label="自定义附加请求参数（JSON）"
                              placeholder={'{"temperature": 0.2}'} value={selectedProvider.extraBodyJson ?? ''}
                              aria-invalid={Boolean(jsonError)}
                              onChange={event => patchSelectedProvider({ extraBodyJson: event.target.value })} />
                            <span className="field-hint">参数将明文保存，请勿填写密钥。</span>
                          </details>
                          {jsonError && <span className="badge error" role="alert">{jsonError}</span>}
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
                            disabled={savingProvider || Boolean(jsonError)}
                            onClick={() => void persistConfigAndSecret(true)}
                          >
                            <ToolIcon name="save" />
                            <span>{savingProvider ? '保存中…' : '保存配置'}</span>
                          </button>

                          {!(activeTranslator.kind === 'llm' && activeTranslator.id === selectedProvider.id) && (
                            <button
                              type="button"
                              className="btn"
                              disabled={savingProvider || Boolean(jsonError)}
                              onClick={() =>
                                void handleSetActiveTranslator({ kind: 'llm', id: selectedProvider.id })
                              }
                            >
                              <ToolIcon name="check" />
                              <span>设为默认翻译引擎</span>
                            </button>
                          )}

                          <button
                            type="button"
                            className="btn"
                            disabled={testResult.status === 'testing' || savingProvider || Boolean(jsonError)}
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
              </>
            )}
          </div>
        ) : tab === 'general' ? (
          <div className="settings-section">
            <div className="section-head">
              <div>
                <h2>快捷键与通用</h2>
                <p>自定义全局热键、外观主题与开机启动行为。</p>
              </div>
            </div>

            <section className="settings-card glass">
              <label className="card-title-row">
                <span className="card-title">划词窗口透明度</span>
                <input type="range" aria-label="划词窗口透明度" min={40} max={100}
                  value={config.bubbleOpacity ?? 100}
                  onChange={event => {
                    const bubbleOpacity = event.currentTarget.valueAsNumber
                    setConfig(prev => ({ ...prev, bubbleOpacity }))
                    opacityWrites.current = opacityWrites.current.then(() => saveBubbleOpacity(bubbleOpacity))
                      .catch(error => notify(errorText(error)))
                  }} />
                <output>{config.bubbleOpacity ?? 100}%</output>
              </label>
            </section>
            <section className="settings-card glass">
              <div className="card-title-row">
                <h3 className="card-title">工具栏排序</h3>
              </div>
              <p className="field-hint">拖拽工具或点击上移、下移，自动保存。前十位对应 1–9、0，— 表示无数字键。</p>
              <div className="order-columns">
                <OrderList title="截图工具栏" order={config.captureToolOrder}
                  defaults={DEFAULT_CONFIG.captureToolOrder} onChange={order => changeOrder('captureToolOrder', order)} />
                <OrderList title="屏幕批注工具栏" order={config.annotationToolOrder}
                  defaults={DEFAULT_CONFIG.annotationToolOrder} onChange={order => changeOrder('annotationToolOrder', order)} />
              </div>
            </section>
            <section className="settings-card glass">
              <div className="card-title-row">
                <h3 className="card-title">全局快捷键</h3>
                <span className="field-hint">点击「修改」后按下新组合键，按 Esc 取消录入</span>
              </div>

              <div className="shortcut-list">
                {ACTION_META.map(({ action, label, defaultAccelerator }) => {
                  const current =
                    shortcuts.find((item) => item.action === action)?.accelerator ?? defaultAccelerator
                  const recording = recordingAction === action
                  const conflicted = conflictActions.has(action)
                  return (
                    <div key={action} className={`shortcut-row${conflicted ? ' is-conflict' : ''}`}>
                      <div>
                        <div className="shortcut-name">
                          <span>{label}</span>
                          {conflicted && <span className="badge error">{conflictActions.get(action)}</span>}
                        </div>
                        <span className="field-hint">默认 {defaultAccelerator}</span>
                      </div>
                      <div className="shortcut-controls">
                        <span className={`kbd-pill${recording ? ' recording' : ''}`}>
                          {recording ? recorder.hint : current}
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

              <div className="setting-row">
                <div>
                  <div className="shortcut-name">首次启动 3 步引导</div>
                  <span className="field-hint">重新核对全局热键与默认翻译引擎配置</span>
                </div>
                <button
                  type="button"
                  className="btn"
                  onClick={() => {
                    setOnboardingError(null)
                    setManualOnboardingOpen(true)
                  }}
                >
                  <ToolIcon name="sparkles" />
                  <span>打开新手引导</span>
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
                <h3 className="card-title">离线 OCR 模型（轻 / 精双档）</h3>
                <div className="segmented" role="group" aria-label="离线 OCR 档位">
                  {OCR_PROFILES.map((profile) => (
                    <button
                      key={profile}
                      type="button"
                      aria-pressed={config.ocrProfile === profile}
                      onClick={() => void handleSelectOcrProfile(profile)}
                    >
                      <span>{OCR_PROFILE_META[profile].label}</span>
                    </button>
                  ))}
                </div>
              </div>

              <p className="card-desc">
                完全离线运行的本地文字识别引擎，支持中英日韩多语种与段落聚合排版。可按需选择「极速版 (Mobile)」或「高精版 (Server)」，两套权重互不干扰，识别空闲后自动释放内存。
              </p>

              <div className="ocr-profile-grid">
                {OCR_PROFILES.map((profile) => {
                  const preset = OCR_PROFILE_META[profile]
                  const info = ocrModels[profile]
                  const busy = ocrBusyMap[profile]
                  const isActive = config.ocrProfile === profile
                  return (
                    <div
                      key={profile}
                      className={`ocr-profile-card${isActive ? ' is-active' : ''}`}
                    >
                      <div className="ocr-profile-head">
                        <div className="ocr-profile-title">
                          <strong>{preset.label}</strong>
                          <span className="badge muted">{preset.approxSize}</span>
                          {isActive && <span className="badge accent">当前使用</span>}
                        </div>
                        <span
                          className={`badge ${
                            info.state === 'ready'
                              ? 'ok'
                              : info.state === 'downloading'
                                ? 'accent'
                                : info.state === 'failed'
                                  ? 'error'
                                  : 'warn'
                          }`}
                        >
                          {info.state === 'ready'
                            ? '已下载 · 就绪'
                            : info.state === 'downloading'
                              ? `下载中 ${Math.round(info.progress * 100)}%`
                              : info.state === 'failed'
                                ? '下载失败'
                                : '未下载'}
                        </span>
                      </div>

                      <p className="card-desc">{preset.description}</p>

                      {info.state === 'downloading' && (
                        <>
                          <div className="progress-track">
                            <div
                              className="progress-fill"
                              style={{ width: `${Math.round(info.progress * 100)}%` }}
                            />
                          </div>
                          <div className="ocr-progress-meta">
                            <span>正在下载 {preset.shortLabel} 模型… {Math.round(info.progress * 100)}%</span>
                            <span>
                              {info.downloadedBytes
                                ? `${formatBytes(info.downloadedBytes)} / ${formatBytes(info.totalBytes)}`
                                : ''}
                            </span>
                          </div>
                        </>
                      )}

                      {info.state === 'ready' && (
                        <div className="ocr-profile-meta">
                          <span>版本：{info.version || preset.version}</span>
                          <span>占用：{formatBytes(info.sizeBytes ?? info.totalBytes)}</span>
                          {info.modelDir || info.dir ? (
                            <span className="ocr-profile-dir" title={info.modelDir || info.dir || undefined}>
                              目录：{info.modelDir || info.dir}
                            </span>
                          ) : null}
                        </div>
                      )}

                      {info.state === 'failed' && info.error && (
                        <div className="alert-banner" role="alert">
                          <ToolIcon name="alert" />
                          <span>{info.error}</span>
                        </div>
                      )}

                      <div className="action-row">
                        {!isActive && (
                          <button
                            type="button"
                            className="btn"
                            onClick={() => void handleSelectOcrProfile(profile)}
                          >
                            设为默认档位
                          </button>
                        )}
                        {info.state === 'downloading' ? (
                          <button
                            type="button"
                            className="btn danger"
                            onClick={() => void handleCancelOcrDownload(profile)}
                          >
                            <ToolIcon name="stop" />
                            <span>取消下载</span>
                          </button>
                        ) : info.state === 'ready' ? (
                          <button
                            type="button"
                            className="btn danger"
                            disabled={busy}
                            onClick={() => void handleDeleteOcrModel(profile)}
                          >
                            <ToolIcon name="clear" />
                            <span>删除模型</span>
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="btn primary"
                            disabled={busy}
                            onClick={() => void handleStartOcrDownload(profile)}
                          >
                            <ToolIcon name="download" />
                            <span>{isModelMissing(info.state) ? `下载${preset.shortLabel}` : '重新下载'}</span>
                          </button>
                        )}
                      </div>
                    </div>
                  )
                })}
              </div>
            </section>
          </div>
        ) : null}
        <AboutSettings
          active={tab === 'about'}
          settings={settings}
          loaded={settingsLoaded}
          syncSettings={syncSettings}
          notify={notify}
        />
      </main>

      <OnboardingModal
        open={onboardingOpen}
        shortcuts={shortcuts}
        recorder={recorder}
        conflictBanner={shortcutConflict}
        errorMessage={onboardingError ?? (previewReadFailed ? '无法读取浏览器设置。可选择「跳过引导」，仅本次生效。' : null)}
        config={config}
        meta={meta}
        secretStatus={secretStatus}
        selectedTranslator={activeTranslator}
        onSelectTranslator={(translator) => handleSetActiveTranslator(translator, false)}
        onFinish={handleFinishOnboarding}
      />

      {toast && <div className="toast glass" role="status">{toast}</div>}
    </div>
  )
}
