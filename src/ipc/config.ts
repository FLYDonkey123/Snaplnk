import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import {
  DEFAULT_CONFIG,
  DEFAULT_SETTINGS,
  extractOrigin,
  getTraditionalPreset,
  isThemeMode,
  isTraditionalEngineId,
  mergeShortcutsWithDefaults,
  mergeTraditionalEngines,
  sanitizeActiveTranslator,
  traditionalSecretId,
  type AppConfig,
  type AppSettings,
  type ProbeInput,
  type SettingsUpdateInput,
} from '../engine/configModel'
import type { Shortcut } from '../types/ipc'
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

function writeJson(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch {
    // Ignore storage errors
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
    ? raw.providers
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
  const providers = config.providers.map((item) => ({
    id: item.id,
    baseUrl: item.baseUrl.trim(),
    model: item.model.trim(),
    visionModel: item.visionModel?.trim() ? item.visionModel.trim() : null,
  }))
  const activeTranslator = sanitizeActiveTranslator({
    providers,
    activeId: config.activeId ?? null,
    engines,
    activeTranslator: config.activeTranslator ?? null,
  })
  const payload: AppConfig = {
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
    writeJson(PREVIEW_CONFIG_KEY, payload)
    return
  }
  await invoke<void>('config_save', { input: payload })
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
  const payload: ProbeInput = {}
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

function normalizeSettings(raw: Partial<AppSettings> | null | undefined): AppSettings {
  return {
    ...DEFAULT_SETTINGS,
    ...raw,
    theme: isThemeMode(raw?.theme) ? raw.theme : 'system',
    shortcuts: mergeShortcutsWithDefaults(raw?.shortcuts ?? []),
    onboardingCompleted: typeof raw?.onboardingCompleted === 'boolean' ? raw.onboardingCompleted : false,
  }
}

export async function getSettings(): Promise<AppSettings> {
  if (!isTauri()) {
    const stored = readJson<Partial<AppSettings>>(PREVIEW_SETTINGS_KEY, DEFAULT_SETTINGS)
    return normalizeSettings(stored)
  }
  const result = await invoke<Partial<AppSettings>>('settings_get')
  return normalizeSettings(result)
}

export async function updateSettings(preferences: SettingsUpdateInput): Promise<AppSettings> {
  const input: SettingsUpdateInput = {
    language: preferences.language,
    saveDirectory: preferences.saveDirectory,
    ...(preferences.theme ? { theme: preferences.theme } : {}),
    ...(typeof preferences.onboardingCompleted === 'boolean'
      ? { onboardingCompleted: preferences.onboardingCompleted }
      : {}),
  }
  if (!isTauri()) {
    const current = await getSettings()
    const next: AppSettings = {
      ...current,
      language: input.language,
      saveDirectory: input.saveDirectory,
      theme: input.theme ?? current.theme ?? 'system',
      onboardingCompleted:
        typeof input.onboardingCompleted === 'boolean'
          ? input.onboardingCompleted
          : current.onboardingCompleted,
    }
    writeJson(PREVIEW_SETTINGS_KEY, next)
    return next
  }
  const result = await invoke<Partial<AppSettings>>('settings_update', { input })
  return normalizeSettings(result)
}

export async function updateShortcut(shortcut: Shortcut): Promise<void> {
  if (!isTauri()) {
    const current = await getSettings()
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
    const current = await getSettings()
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
