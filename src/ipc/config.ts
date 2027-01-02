import { useEffect, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import {
  normalizeOrders, type ToolOrders, DEFAULT_CONFIG, canonicalModel, normalizeBubbleOpacity,
  extraError,
  extractOrigin,
  getTraditionalPreset,
  isTraditionalEngineId,
  mergeTraditionalEngines,
  normalizeSettings,
  normalizeUpdateMirror,
  sanitizeActiveTranslator,
  traditionalSecretId,
  type AppConfig,
  type AppSettings,
  type ProbeInput,
  type SettingsUpdateInput,
} from '../engine/configModel'
import type { BindingStatus, Shortcut } from '../types/ipc'
import { call, isTauri } from './client'

const PREVIEW_CONFIG_KEY = 'snapink.preview.config'
const PREVIEW_SETTINGS_KEY = 'snapink.preview.settings'
const PREVIEW_SECRETS_KEY = 'snapink.preview.secrets'

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return structuredClone(fallback)
    return JSON.parse(raw) as T
  } catch {
    return structuredClone(fallback)
  }
}

function writeJson(key: string, value: unknown, storage: Pick<Storage, 'setItem'> = localStorage): void {
  try {
    storage.setItem(key, JSON.stringify(value))
  } catch {
    throw new Error('无法写入浏览器本地存储，请检查存储权限和可用空间。')
  }
}

function previewSecretKey(providerId: string): string {
  if (providerId.startsWith('translator:')) return providerId
  const config = readJson<AppConfig>(PREVIEW_CONFIG_KEY, DEFAULT_CONFIG)
  const found = config.providers.find((item) => item.id === providerId)
  const origin = extractOrigin(found?.baseUrl) ?? 'unknown'
  return `${providerId}@${origin}`
}

function normalizeConfig(raw: Partial<AppConfig> | null | undefined): AppConfig {
  const providers = Array.isArray(raw?.providers) && raw.providers.length > 0
    ? raw.providers.map(p => ({
      ...p, model: canonicalModel(p.baseUrl, p.model),
      visionModel: p.visionModel && canonicalModel(p.baseUrl, p.visionModel),
    }))
    : structuredClone(DEFAULT_CONFIG.providers)
  const engines = mergeTraditionalEngines(raw?.engines)
  const activeTranslator =
    raw?.activeTranslator &&
    (raw.activeTranslator.kind === 'llm' || raw.activeTranslator.kind === 'traditional') &&
    typeof raw.activeTranslator.id === 'string' &&
    raw.activeTranslator.id.trim()
      ? { kind: raw.activeTranslator.kind, id: raw.activeTranslator.id }
      : null

  return {
    providers,
    activeId: raw?.activeId ?? providers[0]?.id ?? null,
    targetLanguage: raw?.targetLanguage || DEFAULT_CONFIG.targetLanguage,
    visionId: raw?.visionId ?? null,
    systemPrompt: raw?.systemPrompt ?? '',
    engines,
    activeTranslator,
    ...normalizeOrders(raw),
    bubbleOpacity: normalizeBubbleOpacity(raw?.bubbleOpacity),
    ocrProfile: raw?.ocrProfile === 'server' ? 'server' : 'mobile',
  }
}

export async function getConfig(): Promise<AppConfig> {
  if (!isTauri()) {
    return normalizeConfig(readJson<AppConfig>(PREVIEW_CONFIG_KEY, DEFAULT_CONFIG))
  }
  const raw = await invoke<Partial<AppConfig>>('config_get')
  return normalizeConfig(raw)
}

export async function saveConfig(config: AppConfig): Promise<void> {
  const engines = mergeTraditionalEngines(config.engines).map((item) => ({
    id: item.id,
    kind: item.kind,
    enabled: Boolean(item.enabled),
    appId: item.appId?.trim() ? item.appId.trim() : null,
    region: item.region?.trim() ? item.region.trim() : null,
    customEndpoint: item.customEndpoint?.trim() ? item.customEndpoint.trim() : null,
  }))
  for (const p of config.providers) {
    const issue = extraError(p.extraBodyJson)
    if (issue) throw new Error(issue)
  }
  const providers = config.providers.map((item) => ({
    id: item.id,
    baseUrl: item.baseUrl.trim(),
    model: canonicalModel(item.baseUrl, item.model.trim()),
    disableThinking: item.disableThinking,
    extraBodyJson: item.extraBodyJson,
    visionModel: item.visionModel?.trim() ? canonicalModel(item.baseUrl, item.visionModel.trim()) : null,
  }))
  const activeTranslator = sanitizeActiveTranslator({
    providers,
    activeId: config.activeId ?? null,
    engines,
    activeTranslator: config.activeTranslator ?? null,
  })
  // Independent toolbar preferences have their own partial writes. A translator
  // window may still hold the order from before a settings change.
  const payload: Omit<AppConfig, keyof ToolOrders> = {
    providers,
    activeId: config.activeId ?? null,
    targetLanguage: config.targetLanguage,
    visionId: config.visionId ?? null,
    systemPrompt: config.systemPrompt ?? '',
    engines,
    activeTranslator,
    ocrProfile: config.ocrProfile === 'server' ? 'server' : 'mobile',
  }
  if (!isTauri()) {
    writeJson(PREVIEW_CONFIG_KEY, { ...readJson(PREVIEW_CONFIG_KEY, DEFAULT_CONFIG), ...payload })
    return
  }
  await invoke<void>('config_save', { input: payload })
}

export async function saveToolOrder<K extends keyof ToolOrders>(key: K, order: ToolOrders[K]) {
  const input = { [key]: normalizeOrders({ [key]: order })[key] }
  if (isTauri()) return invoke<void>('config_save', { input })
  writeJson(PREVIEW_CONFIG_KEY, { ...readJson(PREVIEW_CONFIG_KEY, DEFAULT_CONFIG), ...input })
}

export function useToolOrders() {
  const [orders, setOrders] = useState(() => normalizeOrders())
  useEffect(() => {
    let disposed = false
    let revision = 0
    const apply = (value: ToolOrders) => {
      revision++
      if (!disposed) setOrders(normalizeOrders(value))
    }
    const refresh = async () => {
      const before = revision
      const config = await getConfig()
      if (revision === before) apply(config)
    }
    const storage = (e: StorageEvent) => {
      if (e.key === PREVIEW_CONFIG_KEY || e.key === null) void refresh()
    }
    const off = isTauri() ? listen<ToolOrders>('toolbar-order', e => apply(e.payload)) : null
    if (!off) window.addEventListener('storage', storage)
    void Promise.resolve(off).catch(() => {}).then(refresh).catch(() => {})
    return () => {
      disposed = true
      window.removeEventListener('storage', storage)
      void off?.then(remove => remove()).catch(() => {})
    }
  }, [])
  return orders
}

export async function saveBubbleOpacity(value: number) {
  const bubbleOpacity = normalizeBubbleOpacity(value)
  if (isTauri()) return invoke<void>('config_save', { input: { bubbleOpacity } })
  writeJson(PREVIEW_CONFIG_KEY, { ...readJson(PREVIEW_CONFIG_KEY, DEFAULT_CONFIG), bubbleOpacity })
}

export function watchBubbleOpacity(update: (value: number) => void) {
  let disposed = false
  let revision = 0
  const apply = (value?: number) => {
    revision++
    if (!disposed) update(normalizeBubbleOpacity(value))
  }
  const refresh = async () => {
    const before = revision
    const config = await getConfig()
    if (revision === before) apply(config.bubbleOpacity)
  }
  const onStorage = (e: StorageEvent) => {
    if (e.key === PREVIEW_CONFIG_KEY) void refresh()
  }
  const off = isTauri() ? listen<number>('bubble-opacity', e => apply(e.payload)) : null
  if (!off) window.addEventListener('storage', onStorage)
  void Promise.resolve(off).then(refresh).catch(() => {})
  return () => {
    disposed = true
    window.removeEventListener('storage', onStorage)
    void off?.then(remove => remove()).catch(() => {})
  }
}

export async function setSecret(providerId: string, apiKey: string): Promise<void> {
  if (!isTauri()) {
    const map = readJson<Record<string, boolean>>(PREVIEW_SECRETS_KEY, {})
    map[previewSecretKey(providerId)] = apiKey.trim().length > 0
    writeJson(PREVIEW_SECRETS_KEY, map)
    return
  }
  await call('secret_set', { providerId, apiKey })
}

export async function hasSecret(providerId: string): Promise<boolean> {
  if (!isTauri()) {
    const map = readJson<Record<string, boolean>>(PREVIEW_SECRETS_KEY, {})
    return Boolean(map[previewSecretKey(providerId)])
  }
  return await call('secret_has', { providerId })
}

export async function deleteSecret(providerId: string): Promise<void> {
  if (!isTauri()) {
    const map = readJson<Record<string, boolean>>(PREVIEW_SECRETS_KEY, {})
    delete map[previewSecretKey(providerId)]
    writeJson(PREVIEW_SECRETS_KEY, map)
    return
  }
  await invoke<void>('secret_delete', { input: { providerId } })
}

export async function testLlmConnection(probe: ProbeInput): Promise<number> {
  const targetId = (probe.engineId ?? probe.providerId ?? '').trim()
  const payload: ProbeInput = { disableThinking: probe.disableThinking, extraBodyJson: probe.extraBodyJson }
  if (probe.providerId !== undefined && probe.providerId.trim()) payload.providerId = probe.providerId.trim()
  if (probe.engineId !== undefined && probe.engineId.trim()) payload.engineId = probe.engineId.trim()
  if (probe.baseUrl !== undefined) payload.baseUrl = probe.baseUrl.trim()
  if (probe.model !== undefined) payload.model = probe.model.trim()
  if (probe.apiKey !== undefined && probe.apiKey.trim()) payload.apiKey = probe.apiKey.trim()
  if (probe.appId !== undefined && probe.appId.trim()) payload.appId = probe.appId.trim()
  if (probe.region !== undefined && probe.region.trim()) payload.region = probe.region.trim()
  if (probe.customEndpoint !== undefined && probe.customEndpoint.trim()) {
    payload.customEndpoint = probe.customEndpoint.trim()
  }

  if (!isTauri()) {
    const config = normalizeConfig(readJson<AppConfig>(PREVIEW_CONFIG_KEY, DEFAULT_CONFIG))
    if (isTraditionalEngineId(targetId)) {
      const preset = getTraditionalPreset(targetId)
      const savedEngine = config.engines.find((e) => e.id === targetId)
      await new Promise((resolve) => window.setTimeout(resolve, preset?.keyless ? 95 : 180))
      if (preset?.keyless) {
        return targetId === 'bing' ? 68 : 92
      }
      const effectiveAppId = payload.appId || savedEngine?.appId?.trim() || ''
      if (preset?.requiresAppId && !effectiveAppId) {
        throw new Error(`请先填写 ${preset.appIdLabel || 'AppID'}`)
      }
      const secretId = traditionalSecretId(targetId)
      const hasKey = Boolean(payload.apiKey) || (secretId ? await hasSecret(secretId) : false)
      if (!hasKey) {
        throw new Error(`请先填写 ${preset?.secretLabel || '密钥'}`)
      }
      return 118
    }

    const saved = config.providers.find((item) => item.id === targetId)
    const url = payload.baseUrl || saved?.baseUrl || ''
    const model = payload.model || saved?.model || ''
    if (!url || !model) throw new Error('请填写 Base URL 和 Model')
    const isLocal = url.includes('127.0.0.1') || url.includes('localhost') || url.includes('[::1]')
    const sameOrigin = saved ? extractOrigin(saved.baseUrl) === extractOrigin(url) : false
    const hasKey = Boolean(payload.apiKey) || (sameOrigin && (await hasSecret(targetId)))
    await new Promise((resolve) => window.setTimeout(resolve, 240))
    if (!isLocal && !hasKey) {
      throw new Error('请先配置该服务的 API Key')
    }
    return 142
  }
  return await invoke<number>('llm_test_connection', { input: payload })
}

// Keep the preview read/modify/write synchronous so adjacent saves cannot both
// read the same old value. Never replace unreadable preferences with defaults.
export function previewSettings(
  patch?: SettingsUpdateInput,
  storage?: Pick<Storage, 'getItem' | 'setItem'>,
): AppSettings {
  let stored: Partial<AppSettings>
  try {
    // Accessing the storage property itself may throw in a restricted preview.
    storage ??= localStorage
    const raw = storage.getItem(PREVIEW_SETTINGS_KEY)
    stored = raw === null ? {} : JSON.parse(raw)
  } catch {
    throw new Error('无法读取浏览器本地设置，请检查存储权限。')
  }
  const next = normalizeSettings({ ...stored, ...patch })
  if (patch) writeJson(PREVIEW_SETTINGS_KEY, next, storage)
  return next
}

export async function getSettings(): Promise<AppSettings> {
  if (!isTauri()) return previewSettings()
  const result = await invoke<Partial<AppSettings>>('settings_get')
  return normalizeSettings(result)
}

export async function updateSettings(preferences: SettingsUpdateInput): Promise<AppSettings> {
  // Omitted fields are unchanged. Explicit null clears the directory or mirror.
  const input: SettingsUpdateInput = {}
  if (preferences.language !== undefined) input.language = preferences.language
  if (preferences.saveDirectory !== undefined) input.saveDirectory = preferences.saveDirectory
  if (preferences.theme !== undefined) input.theme = preferences.theme
  if (preferences.onboardingCompleted !== undefined) input.onboardingCompleted = preferences.onboardingCompleted
  if (preferences.autoCheckUpdate !== undefined) input.autoCheckUpdate = preferences.autoCheckUpdate
  if (preferences.updateMirrorUrl !== undefined) input.updateMirrorUrl = normalizeUpdateMirror(preferences.updateMirrorUrl)
  if (!isTauri()) return previewSettings(input)
  return normalizeSettings(await call('settings_update', input))
}

export async function updateShortcut(shortcut: Shortcut): Promise<void> {
  if (!isTauri()) {
    const current = previewSettings()
    const conflict = current.shortcuts.find(
      (item) => item.action !== shortcut.action && item.accelerator.toLowerCase() === shortcut.accelerator.toLowerCase(),
    )
    if (conflict) {
      throw new Error(`快捷键 ${shortcut.accelerator} 与其他功能冲突`)
    }
    const next: AppSettings = {
      ...current,
      shortcuts: current.shortcuts.map((item) => (item.action === shortcut.action ? shortcut : item)),
    }
    writeJson(PREVIEW_SETTINGS_KEY, next)
    return
  }
  await call('shortcut_update', shortcut)
}

export async function setAutostart(enabled: boolean): Promise<void> {
  if (!isTauri()) {
    const current = previewSettings()
    writeJson(PREVIEW_SETTINGS_KEY, { ...current, autostart: enabled })
    return
  }
  await call('autostart_set', { enabled })
}

export interface SettingsEventHandlers {
  onSettingsChanged?: (settings: AppSettings) => void
  onShortcutConflict?: (shortcut: Shortcut) => void
}

/**
 * Subscribe to settings and shortcut conflict events with leak-proof unmount cleanup.
 */
export function subscribeSettingsEvents(handlers: SettingsEventHandlers): () => void {
  if (!isTauri()) return () => {}
  let alive = true
  const unlisteners: UnlistenFn[] = []

  const attach = <T,>(name: string, callback: (payload: T) => void) => {
    void listen<T>(name, (event) => {
      if (alive) callback(event.payload)
    }).then((off) => {
      if (!alive) {
        off()
        return
      }
      unlisteners.push(off)
    }).catch(() => {})
  }

  if (handlers.onSettingsChanged) {
    attach<Partial<AppSettings>>('settings:changed', (payload) => {
      if (payload && typeof payload === 'object') {
        handlers.onSettingsChanged?.(normalizeSettings(payload))
      }
    })
  }
  if (handlers.onShortcutConflict) {
    attach<Shortcut>('shortcut:conflict', (payload) => {
      if (payload && typeof payload === 'object') handlers.onShortcutConflict?.(payload)
    })
  }

  return () => {
    alive = false
    for (const off of unlisteners.splice(0)) off()
  }
}

export async function listModels(input: ProbeInput) {
  if (!isTauri()) throw new Error('预览模式不连接模型服务，可手动填写')
  return invoke<string[]>('llm_list_models', { input })
}

export async function recording(enabled: boolean) {
  if (isTauri()) await invoke('shortcut_recording', { input: { enabled } })
}

export async function bindingStatus(): Promise<BindingStatus[]> {
  if (isTauri()) return invoke('shortcut_status')
  return previewSettings().shortcuts.map(s => ({ ...s, bound: true, actual: [s.accelerator], error: null }))
}
