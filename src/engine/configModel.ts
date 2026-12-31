import type { Action, Config, Preferences, Provider, Settings, Shortcut } from '../types/ipc'

export type ThemeMode = 'system' | 'light' | 'dark'

export interface ModelProvider extends Provider {
  visionModel?: string | null
}

export interface AppConfig extends Omit<Config, 'providers'> {
  providers: ModelProvider[]
  activeId: string | null
  targetLanguage: string
  visionId?: string | null
  systemPrompt?: string
}

export interface AppSettings extends Settings {
  theme?: ThemeMode
}

export interface SettingsUpdateInput extends Preferences {
  theme?: ThemeMode
}

export interface ProbeInput {
  providerId: string
  baseUrl?: string
  model?: string
  apiKey?: string
}

export interface ProviderPreset {
  key: string
  label: string
  baseUrl: string
  defaultModel: string
  vlmModel?: string
  requiresApiKey: boolean
  hint: string
}

export interface ProviderMeta {
  label: string
  presetKey?: string
}

export interface ExtendedConfigMeta {
  providerMeta: Record<string, ProviderMeta>
}

export const DEFAULT_SYSTEM_PROMPT =
  '你是一位精准、自然的专业翻译助手。请将用户提供的文本准确翻译为目标语言，保留原有段落结构与专业术语，仅输出译文，不要附加解释。'

export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  {
    key: 'deepseek',
    label: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    requiresApiKey: true,
    hint: '高性价比通用与代码翻译',
  },
  {
    key: 'qwen',
    label: '通义千问 (Qwen)',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen-plus',
    vlmModel: 'qwen-vl-max',
    requiresApiKey: true,
    hint: '阿里云百炼 OpenAI 兼容接口，支持文本与视觉模型',
  },
  {
    key: 'glm',
    label: '智谱 GLM',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    defaultModel: 'glm-4-flash',
    vlmModel: 'glm-4v-flash',
    requiresApiKey: true,
    hint: '智谱开放平台，支持 GLM-4 与视觉模型',
  },
  {
    key: 'kimi',
    label: 'Kimi',
    baseUrl: 'https://api.moonshot.cn/v1',
    defaultModel: 'moonshot-v1-8k',
    requiresApiKey: true,
    hint: 'Moonshot AI 长文本翻译',
  },
  {
    key: 'ark',
    label: '火山方舟',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    defaultModel: 'doubao-1-5-pro-32k-250115',
    requiresApiKey: true,
    hint: '字节火山引擎方舟（Model 填推理接入点或模型 ID）',
  },
  {
    key: 'siliconflow',
    label: '硅基流动',
    baseUrl: 'https://api.siliconflow.cn/v1',
    defaultModel: 'deepseek-ai/DeepSeek-V3',
    vlmModel: 'Qwen/Qwen2.5-VL-72B-Instruct',
    requiresApiKey: true,
    hint: 'SiliconFlow 聚合开源文本与多模态模型',
  },
  {
    key: 'ollama',
    label: '本地 Ollama',
    baseUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: 'qwen2.5',
    vlmModel: 'llava:7b',
    requiresApiKey: false,
    hint: '本地离线模型服务，无需 API Key',
  },
  {
    key: 'custom',
    label: '自定义 OpenAI 兼容',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    vlmModel: 'gpt-4o-mini',
    requiresApiKey: true,
    hint: '任意兼容 OpenAI Chat Completions 协议的接口',
  },
] as const

export const ACTION_META: readonly { action: Action; label: string; defaultAccelerator: string }[] = [
  { action: 'capture', label: '截屏', defaultAccelerator: 'F1' },
  { action: 'pin', label: '贴图', defaultAccelerator: 'F3' },
  { action: 'annotation', label: '屏幕批注', defaultAccelerator: 'Alt+D' },
  { action: 'translate', label: '截屏翻译', defaultAccelerator: 'Alt+T' },
  { action: 'ocr', label: '截屏识字', defaultAccelerator: 'Alt+O' },
]

export const DEFAULT_SHORTCUTS: Shortcut[] = ACTION_META.map(({ action, defaultAccelerator }) => ({
  action,
  accelerator: defaultAccelerator,
}))

export const DEFAULT_SETTINGS: AppSettings = {
  autostart: false,
  shortcuts: DEFAULT_SHORTCUTS,
  language: 'zh-CN',
  saveDirectory: null,
  theme: 'system',
}

export const DEFAULT_CONFIG: AppConfig = {
  providers: [
    {
      id: 'deepseek',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-chat',
      visionModel: null,
    },
    {
      id: 'qwen',
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      model: 'qwen-plus',
      visionModel: 'qwen-vl-max',
    },
  ],
  activeId: 'deepseek',
  visionId: 'qwen',
  targetLanguage: 'zh-CN',
  systemPrompt: '',
}

export const DEFAULT_EXTENDED_META: ExtendedConfigMeta = {
  providerMeta: {
    deepseek: { label: 'DeepSeek', presetKey: 'deepseek' },
    qwen: { label: '通义千问 (Qwen)', presetKey: 'qwen' },
    glm: { label: '智谱 GLM', presetKey: 'glm' },
    kimi: { label: 'Kimi', presetKey: 'kimi' },
    ark: { label: '火山方舟', presetKey: 'ark' },
    siliconflow: { label: '硅基流动', presetKey: 'siliconflow' },
    ollama: { label: '本地 Ollama', presetKey: 'ollama' },
  },
}

const THEME_STORAGE_KEY = 'snapink.theme'
const THEME_CHANNEL = 'snapink-theme'
const EXTENDED_META_KEY = 'snapink.config.meta'

export function createProviderFromPreset(preset: ProviderPreset, existingIds: readonly string[]): {
  provider: ModelProvider
  meta: ProviderMeta
} {
  let suffix = 1
  let id = preset.key
  while (existingIds.includes(id)) {
    suffix += 1
    id = `${preset.key}-${suffix}`
  }
  return {
    provider: {
      id,
      baseUrl: preset.baseUrl,
      model: preset.defaultModel,
      visionModel: preset.vlmModel ?? null,
    },
    meta: {
      label: suffix > 1 ? `${preset.label} ${suffix}` : preset.label,
      presetKey: preset.key,
    },
  }
}

export function inferProviderLabel(provider: Provider, meta: Record<string, ProviderMeta>): string {
  const saved = meta[provider.id]?.label?.trim()
  if (saved) return saved
  const byId = PROVIDER_PRESETS.find((preset) => preset.key === provider.id)
  if (byId) return byId.label
  const matched = PROVIDER_PRESETS.find((preset) =>
    provider.baseUrl.toLowerCase().includes(preset.baseUrl.replace(/^https?:\/\//, '').split('/')[0] ?? ''),
  )
  return matched ? `${matched.label} (${provider.model})` : provider.model || provider.id
}

export function providerRequiresApiKey(provider: Provider, meta: Record<string, ProviderMeta>): boolean {
  const presetKey = meta[provider.id]?.presetKey
  if (presetKey === 'ollama' || provider.id === 'ollama') return false
  const url = provider.baseUrl.toLowerCase()
  return !(
    url.includes('127.0.0.1') ||
    url.includes('localhost') ||
    url.includes('[::1]')
  )
}

export function extractOrigin(rawUrl: string | null | undefined): string | null {
  if (!rawUrl || !rawUrl.trim()) return null
  try {
    return new URL(rawUrl.trim()).origin
  } catch {
    return null
  }
}

/**
 * Backend credentials are scoped to (providerId, origin).
 * Returns true when the user edited Base URL to a different valid origin than the saved one.
 */
export function hasEndpointOriginChanged(savedUrl: string | undefined, draftUrl: string): boolean {
  const oldOrigin = extractOrigin(savedUrl)
  const nextOrigin = extractOrigin(draftUrl)
  if (!oldOrigin || !nextOrigin) return false
  return oldOrigin !== nextOrigin
}

export function mergeShortcutsWithDefaults(shortcuts: readonly Shortcut[]): Shortcut[] {
  const byAction = new Map<Action, string>()
  for (const item of shortcuts) byAction.set(item.action, item.accelerator)
  return ACTION_META.map(({ action, defaultAccelerator }) => ({
    action,
    accelerator: byAction.get(action) ?? defaultAccelerator,
  }))
}

export function formatKeyToAccelerator(event: {
  key: string
  ctrlKey?: boolean
  altKey?: boolean
  shiftKey?: boolean
  metaKey?: boolean
}): string | null {
  const raw = event.key
  if (!raw || ['Control', 'Shift', 'Alt', 'Meta'].includes(raw)) return null
  const parts: string[] = []
  if (event.ctrlKey) parts.push('Ctrl')
  if (event.altKey) parts.push('Alt')
  if (event.shiftKey) parts.push('Shift')
  if (event.metaKey) parts.push('Super')

  let keyName = raw
  if (raw === ' ') keyName = 'Space'
  else if (raw.length === 1) keyName = raw.toUpperCase()
  else if (/^F\d{1,2}$/i.test(raw)) keyName = raw.toUpperCase()
  else if (raw === 'Escape') return null

  const isFunctionKey = /^F\d{1,2}$/.test(keyName)
  if (!isFunctionKey && parts.length === 0) return null
  parts.push(keyName)
  return parts.join('+')
}

export function isThemeMode(value: unknown): value is ThemeMode {
  return value === 'system' || value === 'light' || value === 'dark'
}

export function readThemeMode(): ThemeMode {
  try {
    const raw = localStorage.getItem(THEME_STORAGE_KEY)
    if (isThemeMode(raw)) return raw
  } catch {
    // Ignore storage errors
  }
  return 'system'
}

export function applyThemeMode(mode: ThemeMode): void {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  root.classList.toggle('theme-light', mode === 'light')
  root.classList.toggle('theme-dark', mode === 'dark')
}

export function saveThemeMode(mode: ThemeMode): void {
  applyThemeMode(mode)
  try {
    localStorage.setItem(THEME_STORAGE_KEY, mode)
  } catch {
    // Ignore storage errors
  }
  if (typeof BroadcastChannel !== 'undefined') {
    try {
      const channel = new BroadcastChannel(THEME_CHANNEL)
      channel.postMessage(mode)
      channel.close()
    } catch {
      // Ignore
    }
  }
}

export function initThemeSync(): () => void {
  applyThemeMode(readThemeMode())
  const onStorage = (event: StorageEvent) => {
    if (event.key === THEME_STORAGE_KEY) applyThemeMode(readThemeMode())
  }
  window.addEventListener('storage', onStorage)
  let channel: BroadcastChannel | null = null
  if (typeof BroadcastChannel !== 'undefined') {
    try {
      channel = new BroadcastChannel(THEME_CHANNEL)
      channel.onmessage = (event: MessageEvent<ThemeMode>) => {
        if (isThemeMode(event.data)) applyThemeMode(event.data)
      }
    } catch {
      channel = null
    }
  }
  return () => {
    window.removeEventListener('storage', onStorage)
    channel?.close()
  }
}

export function readExtendedMeta(): ExtendedConfigMeta {
  try {
    const raw = localStorage.getItem(EXTENDED_META_KEY)
    if (!raw) return structuredClone(DEFAULT_EXTENDED_META)
    const parsed = JSON.parse(raw) as Partial<ExtendedConfigMeta>
    return {
      providerMeta: {
        ...DEFAULT_EXTENDED_META.providerMeta,
        ...(parsed.providerMeta && typeof parsed.providerMeta === 'object' ? parsed.providerMeta : {}),
      },
    }
  } catch {
    return structuredClone(DEFAULT_EXTENDED_META)
  }
}

export function saveExtendedMeta(meta: ExtendedConfigMeta): void {
  try {
    localStorage.setItem(EXTENDED_META_KEY, JSON.stringify(meta))
  } catch {
    // Ignore storage errors
  }
}
