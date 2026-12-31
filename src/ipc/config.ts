import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import {
  DEFAULT_CONFIG,
  DEFAULT_SETTINGS,
  extractOrigin,
  isThemeMode,
  mergeShortcutsWithDefaults,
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
  const config = readJson<AppConfig>(PREVIEW_CONFIG_KEY, DEFAULT_CONFIG)
  const found = config.providers.find((item) => item.id === providerId)
  const origin = extractOrigin(found?.baseUrl) ?? 'unknown'
  return `${providerId}@${origin}`
}

export async function getConfig(): Promise<AppConfig> {
  if (!isTauri()) {
    return readJson<AppConfig>(PREVIEW_CONFIG_KEY, DEFAULT_CONFIG)
  }
  return await invoke<AppConfig>('config_get')
}

export async function saveConfig(config: AppConfig): Promise<void> {
  const payload: AppConfig = {
    providers: config.providers.map((item) => ({
      id: item.id,
      baseUrl: item.baseUrl.trim(),
      model: item.model.trim(),
      visionModel: item.visionModel?.trim() ? item.visionModel.trim() : null,
    })),
    activeId: config.activeId ?? null,
    targetLanguage: config.targetLanguage,
    visionId: config.visionId ?? null,
    systemPrompt: config.systemPrompt ?? '',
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
  const payload: ProbeInput = { providerId: probe.providerId }
  if (probe.baseUrl !== undefined) payload.baseUrl = probe.baseUrl.trim()
  if (probe.model !== undefined) payload.model = probe.model.trim()
  if (probe.apiKey !== undefined && probe.apiKey.trim()) payload.apiKey = probe.apiKey.trim()

  if (!isTauri()) {
    const config = readJson<AppConfig>(PREVIEW_CONFIG_KEY, DEFAULT_CONFIG)
    const saved = config.providers.find((item) => item.id === probe.providerId)
    const url = payload.baseUrl || saved?.baseUrl || ''
    const model = payload.model || saved?.model || ''
    if (!url || !model) throw new Error('请填写 Base URL 和 Model')
    const isLocal = url.includes('127.0.0.1') || url.includes('localhost') || url.includes('[::1]')
    const sameOrigin = saved ? extractOrigin(saved.baseUrl) === extractOrigin(url) : false
    const hasKey = Boolean(payload.apiKey) || (sameOrigin && (await hasSecret(probe.providerId)))
    await new Promise((resolve) => window.setTimeout(resolve, 240))
    if (!isLocal && !hasKey) {
      throw new Error('请先配置该服务的 API Key')
    }
    return 142
  }
  return await invoke<number>('llm_test_connection', { input: payload })
}

export async function getSettings(): Promise<AppSettings> {
  if (!isTauri()) {
    const stored = readJson<AppSettings>(PREVIEW_SETTINGS_KEY, DEFAULT_SETTINGS)
    return {
      ...DEFAULT_SETTINGS,
      ...stored,
      theme: isThemeMode(stored.theme) ? stored.theme : 'system',
      shortcuts: mergeShortcutsWithDefaults(stored.shortcuts ?? []),
    }
  }
  const result = await invoke<AppSettings>('settings_get')
  return {
    ...result,
    theme: isThemeMode(result.theme) ? result.theme : 'system',
    shortcuts: mergeShortcutsWithDefaults(result.shortcuts ?? []),
  }
}

export async function updateSettings(preferences: SettingsUpdateInput): Promise<AppSettings> {
  const input: SettingsUpdateInput = {
    language: preferences.language,
    saveDirectory: preferences.saveDirectory,
    ...(preferences.theme ? { theme: preferences.theme } : {}),
  }
  if (!isTauri()) {
    const current = await getSettings()
    const next: AppSettings = {
      ...current,
      language: input.language,
      saveDirectory: input.saveDirectory,
      theme: input.theme ?? current.theme ?? 'system',
    }
    writeJson(PREVIEW_SETTINGS_KEY, next)
    return next
  }
  const result = await invoke<AppSettings>('settings_update', { input })
  return {
    ...result,
    theme: isThemeMode(result.theme) ? result.theme : 'system',
    shortcuts: mergeShortcutsWithDefaults(result.shortcuts ?? []),
  }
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
    attach<AppSettings>('settings:changed', (payload) => {
      if (payload && typeof payload === 'object') {
        handlers.onSettingsChanged?.({
          ...payload,
          theme: isThemeMode(payload.theme) ? payload.theme : 'system',
          shortcuts: mergeShortcutsWithDefaults(payload.shortcuts ?? []),
        })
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
