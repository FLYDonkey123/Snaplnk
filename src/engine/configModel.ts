import type {
  Action,
  ActiveTranslator,
  Config,
  OcrProfile,
  Preferences,
  Provider,
  Settings,
  Shortcut,
  TraditionalEngineConfig,
  TraditionalEngineId,
  TranslatorKind,
} from '../types/ipc'

export const CAPTURE_ORDER = [
  'select', 'rect', 'ellipse', 'line', 'arrow', 'pen', 'highlighter', 'text',
  'mosaic', 'blur', 'spotlight', 'step', 'eraser', 'laser',
] as const
export const ANNOTATION_ORDER = [
  'select', 'pen', 'laser', 'highlighter', 'rect', 'ellipse', 'line', 'arrow', 'text', 'eraser',
] as const
export type CaptureId = typeof CAPTURE_ORDER[number]
export type DrawId = typeof ANNOTATION_ORDER[number]
export const TOOL_LABELS: Record<CaptureId, string> = {
  select: '选择编辑', rect: '矩形', ellipse: '圆形', line: '直线', arrow: '箭头',
  pen: '画笔', highlighter: '荧光笔', text: '文字', mosaic: '马赛克', blur: '高斯模糊',
  spotlight: '聚光灯', step: '序号', eraser: '橡皮擦', laser: '激光笔',
}

export function normalizeToolOrder<T extends string>(raw: unknown, defaults: readonly T[]): T[] {
  const valid = new Set<unknown>(defaults)
  const ids = Array.isArray(raw) ? raw.filter((id): id is T => valid.has(id)) : []
  return [...new Set([...ids, ...defaults])]
}

export function normalizeOrders(raw?: Partial<Config> | null) {
  return {
    captureToolOrder: normalizeToolOrder(raw?.captureToolOrder, CAPTURE_ORDER),
    annotationToolOrder: normalizeToolOrder(raw?.annotationToolOrder, ANNOTATION_ORDER),
  }
}
export type ToolOrders = ReturnType<typeof normalizeOrders>

const digits = '1234567890'
export function toolAtKey<T>(order: readonly T[], key: string): T | undefined {
  return key.length === 1 ? order[digits.indexOf(key)] : undefined
}

export function orderedTools<T extends CaptureId>(order: readonly T[]) {
  return order.map((id, index) => ({ id, label: TOOL_LABELS[id], keyHint: digits[index] }))
}

export type ThemeMode = 'system' | 'light' | 'dark'
export type { ActiveTranslator, OcrProfile, TraditionalEngineConfig, TraditionalEngineId, TranslatorKind }

export interface ModelProvider extends Provider {
  visionModel?: string | null
}

export interface AppConfig extends Omit<Config, 'providers' | 'engines' | 'activeTranslator' | 'ocrProfile'> {
  providers: ModelProvider[]
  activeId: string | null
  targetLanguage: string
  visionId?: string | null
  systemPrompt?: string
  engines: TraditionalEngineConfig[]
  activeTranslator: ActiveTranslator | null
  ocrProfile: OcrProfile
  captureToolOrder: CaptureId[]
  annotationToolOrder: DrawId[]
}

export interface AppSettings extends Settings {
  theme?: ThemeMode
  onboardingCompleted: boolean
}

export interface SettingsUpdateInput extends Preferences {
  theme?: ThemeMode
  onboardingCompleted?: boolean
}

export interface ProbeInput {
  disableThinking?: boolean
  extraBodyJson?: string
  providerId?: string
  engineId?: string
  baseUrl?: string
  model?: string
  apiKey?: string
  appId?: string
  region?: string
  customEndpoint?: string
}

export interface TraditionalEnginePreset {
  id: TraditionalEngineId
  kind: TraditionalEngineId
  label: string
  shortLabel: string
  keyless: boolean
  defaultEnabled: boolean
  requiresAppId: boolean
  appIdLabel?: string
  appIdPlaceholder?: string
  secretLabel?: string
  secretPlaceholder?: string
  supportsRegion?: boolean
  defaultRegion?: string
  regionOptions?: readonly { value: string; label: string }[]
  secretProviderId: string | null
  badge: string
  freeQuota: string
  hint: string
}

export const TENCENT_REGIONS: readonly { value: string; label: string }[] = [
  { value: 'ap-guangzhou', label: '华南地区（广州 · ap-guangzhou，默认）' },
  { value: 'ap-beijing', label: '华北地区（北京 · ap-beijing）' },
  { value: 'ap-shanghai', label: '华东地区（上海 · ap-shanghai）' },
  { value: 'ap-chengdu', label: '西南地区（成都 · ap-chengdu）' },
  { value: 'ap-chongqing', label: '西南地区（重庆 · ap-chongqing）' },
  { value: 'ap-hongkong', label: '港澳台（中国香港 · ap-hongkong）' },
  { value: 'ap-singapore', label: '亚太东南（新加坡 · ap-singapore）' },
  { value: 'na-siliconvalley', label: '美国西部（硅谷 · na-siliconvalley）' },
] as const

export const TRADITIONAL_ENGINE_PRESETS: readonly TraditionalEnginePreset[] = [
  {
    id: 'bing',
    kind: 'bing',
    label: '微软 Bing 翻译',
    shortLabel: 'Bing 翻译',
    keyless: true,
    defaultEnabled: true,
    requiresAppId: false,
    secretProviderId: null,
    badge: '免费·免 Key',
    freeQuota: '免费 · 免 Key · 装完即用',
    hint: '微软 Edge / Bing 免费机翻通道，无需配置密钥即可极速翻译',
  },
  {
    id: 'google',
    kind: 'google',
    label: 'Google 翻译',
    shortLabel: 'Google 翻译',
    keyless: true,
    defaultEnabled: true,
    requiresAppId: false,
    secretProviderId: null,
    badge: '免费·免 Key',
    freeQuota: '免费 · 免 Key · 语种全面',
    hint: 'Google 免费翻译通道，免密钥开箱即用，支持海量语种',
  },
  {
    id: 'tencent',
    kind: 'tencent',
    label: '腾讯翻译 TMT',
    shortLabel: '腾讯翻译',
    keyless: false,
    defaultEnabled: false,
    requiresAppId: true,
    appIdLabel: 'SecretId',
    appIdPlaceholder: '填写腾讯云 API SecretId',
    secretLabel: 'SecretKey',
    secretPlaceholder: '填写腾讯云 API SecretKey（加密写入系统凭据库）',
    supportsRegion: true,
    defaultRegion: 'ap-guangzhou',
    regionOptions: TENCENT_REGIONS,
    secretProviderId: 'translator:tencent',
    badge: '官方 API',
    freeQuota: '免费额度 500 万字符/月',
    hint: '腾讯云机器翻译 TMT，TC3-HMAC-SHA256 签名，中文互译质量极佳',
  },
  {
    id: 'baidu',
    kind: 'baidu',
    label: '百度翻译',
    shortLabel: '百度翻译',
    keyless: false,
    defaultEnabled: false,
    requiresAppId: true,
    appIdLabel: 'AppID',
    appIdPlaceholder: '填写百度翻译开放平台 AppID',
    secretLabel: '密钥 (Secret)',
    secretPlaceholder: '填写百度翻译密钥（加密写入系统凭据库）',
    secretProviderId: 'translator:baidu',
    badge: '官方 API',
    freeQuota: '免费额度 100 万字符/月',
    hint: '百度通用翻译开放平台，国内网络直连稳定',
  },
  {
    id: 'youdao',
    kind: 'youdao',
    label: '有道智云',
    shortLabel: '有道智云',
    keyless: false,
    defaultEnabled: false,
    requiresAppId: true,
    appIdLabel: '应用 ID (AppKey)',
    appIdPlaceholder: '填写有道智云应用 ID (AppKey)',
    secretLabel: '应用密钥 (AppSecret)',
    secretPlaceholder: '填写有道智云应用密钥（加密写入系统凭据库）',
    secretProviderId: 'translator:youdao',
    badge: '官方 API',
    freeQuota: '新用户赠 50 元体验金',
    hint: '网易有道智云文本翻译 API，学术与词典类短语准确度高',
  },
  {
    id: 'deepl',
    kind: 'deepl',
    label: 'DeepL',
    shortLabel: 'DeepL',
    keyless: false,
    defaultEnabled: false,
    requiresAppId: false,
    secretLabel: 'Auth Key（自动区分 Free / Pro）',
    secretPlaceholder: '输入 DeepL Auth Key（以 :fx 结尾自动走 Free 端）',
    secretProviderId: 'translator:deepl',
    badge: '官方 API',
    freeQuota: 'Free API 免费 50 万字符/月',
    hint: '欧洲及英日中高质量神经机翻，自动根据 Auth Key 区分 Free 与 Pro 接口',
  },
] as const

export const TRADITIONAL_ENGINE_IDS = new Set<string>(
  TRADITIONAL_ENGINE_PRESETS.map((item) => item.id),
)

export const DEFAULT_TRADITIONAL_ENGINES: TraditionalEngineConfig[] = TRADITIONAL_ENGINE_PRESETS.map(
  (preset) => ({
    id: preset.id,
    kind: preset.kind,
    enabled: preset.defaultEnabled,
    appId: null,
    region: preset.defaultRegion ?? null,
    customEndpoint: null,
  }),
)

export const DEFAULT_ACTIVE_TRANSLATOR: ActiveTranslator = {
  kind: 'traditional',
  id: 'bing',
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
    defaultModel: 'deepseek-flash',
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
  { action: 'selectionTranslate', label: '划词翻译', defaultAccelerator: 'Alt+Q' },
  { action: 'inputTranslate', label: '输入翻译', defaultAccelerator: 'Ctrl+Alt+I' },
  { action: 'pinClickThrough', label: '贴图穿透', defaultAccelerator: 'Ctrl+Alt+P' },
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
  onboardingCompleted: false,
  autoCheckUpdate: true,
  updateMirrorUrl: null,
}

export function normalizeSettings(raw: Partial<AppSettings> | null | undefined): AppSettings {
  return {
    ...DEFAULT_SETTINGS,
    ...raw,
    theme: isThemeMode(raw?.theme) ? raw.theme : 'system',
    shortcuts: mergeShortcutsWithDefaults(raw?.shortcuts ?? []),
    onboardingCompleted: raw?.onboardingCompleted === true,
    autoCheckUpdate: typeof raw?.autoCheckUpdate === 'boolean' ? raw.autoCheckUpdate : DEFAULT_SETTINGS.autoCheckUpdate,
    updateMirrorUrl: typeof raw?.updateMirrorUrl === 'string' ? raw.updateMirrorUrl.trim() || null : null,
  }
}

// A read started during a write may have sampled the pre-save value, even when
// it was issued later. Protect each confirmed field through all such snapshots.
export function createSettingsSnapshots(publish: (next: AppSettings) => void) {
  type Field = keyof SettingsUpdateInput
  const confirmed = new Map<Field, { write: number; through: number }>()
  let issued = 0
  let applied = 0
  let current = DEFAULT_SETTINGS
  return function beginSnapshot(patch?: SettingsUpdateInput) {
    const sequence = ++issued
    return (next: AppSettings): AppSettings => {
      const fresh = sequence > applied
      if (!fresh && !patch) return current
      const merged = { ...(fresh ? next : current) }
      for (const [key, { through }] of confirmed) {
        if (sequence <= through) Object.assign(merged, { [key]: current[key] })
      }
      // Only the fields actually saved can override a later read. A stale
      // theme reply, for example, must never restore an old mirror.
      if (patch) {
        for (const key of Object.keys(patch) as Field[]) {
          if (patch[key] === undefined || (confirmed.get(key)?.write ?? 0) >= sequence) continue
          confirmed.set(key, { write: sequence, through: issued })
          Object.assign(merged, { [key]: next[key] })
        }
      }
      applied = Math.max(applied, sequence)
      current = merged
      publish(current)
      return current
    }
  }
}

// Match the desktop updater's prefix rules before saving, including in browser preview.
export function normalizeUpdateMirror(value: string | null): string | null {
  const raw = value?.trim()
  if (!raw) return null
  if (/^https:\/\/[^/]/.test(raw) && !/[\\@?#\s]/.test(raw) && new TextEncoder().encode(raw).length <= 2048) {
    try {
      return new URL(raw).href.replace(/\/+$/, '')
    } catch {
      // Show the same guidance for malformed hosts and disallowed prefixes.
    }
  }
  throw new Error('请填写有效的 HTTPS 镜像前缀，不要包含凭据、查询参数或片段。')
}

export const DEFAULT_CONFIG: AppConfig = {
  providers: [
    {
      id: 'deepseek',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-flash',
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
  engines: structuredClone(DEFAULT_TRADITIONAL_ENGINES),
  activeTranslator: { ...DEFAULT_ACTIVE_TRANSLATOR },
  ...normalizeOrders(),
  bubbleOpacity: 100,
  ocrProfile: 'mobile',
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

const functionKey = /^F(?:[1-9]|1\d|2[0-4])$/
const namedKey = /^(?:Space|Tab|Backspace|Enter|Delete|Insert|Home|End|PageUp|PageDown|Arrow(?:Up|Down|Left|Right)|Minus|Equal|Comma|Period|Slash|Backslash|Semicolon|Quote|Backquote|BracketLeft|BracketRight)$/
const keypad = /^Numpad(?:[0-9]|Add|Subtract|Multiply|Divide|Decimal|Enter)$/

export function formatKeyToAccelerator(event: {
  key: string
  code?: string
  location?: number
  getModifierState?: (key: string) => boolean
  ctrlKey?: boolean
  altKey?: boolean
  shiftKey?: boolean
  metaKey?: boolean
}): string | null {
  if (event.key === 'AltGraph' || event.getModifierState?.('AltGraph')) return null
  const code = event.code
  let name: string
  if (code && code !== 'Unidentified') {
    if (/^Key[A-Z]$/.test(code)) name = code.slice(3)
    else if (/^Digit[0-9]$/.test(code)) name = code.slice(5)
    else if (functionKey.test(code) || namedKey.test(code) || keypad.test(code)) name = code
    else return null
  } else {
    if (event.location === 3) return null
    name = event.key === ' ' ? 'Space' : event.key
    if (/^[a-z0-9]$/i.test(name)) name = name.toUpperCase()
    else if (!functionKey.test(name) && !namedKey.test(name)) return null
  }
  const parts: string[] = []
  if (event.ctrlKey) parts.push('Ctrl')
  if (event.altKey) parts.push('Alt')
  if (event.shiftKey) parts.push('Shift')
  if (event.metaKey) parts.push('Super')
  if (!parts.length && !functionKey.test(name)) return null
  return [...parts, name].join('+')
}

const switchable: Record<string, string[]> = {
  'api.deepseek.com': ['deepseek-flash', 'deepseek-v4-pro'],
  'open.bigmodel.cn': ['glm-4.5', 'glm-4.5-air', 'glm-4.5-flash', 'glm-4.6', 'glm-4.7'],
  'ark.cn-beijing.volces.com': ['doubao-seed-1-6-250615', 'doubao-seed-1-6-flash-250715', 'doubao-seed-1-6-251015'],
  'dashscope.aliyuncs.com': ['qwen3-235b-a22b', 'qwen3-30b-a3b', 'qwen3-32b', 'qwen3-14b', 'qwen3-8b', 'qwen3-4b', 'qwen3-1.7b', 'qwen3-0.6b', 'qwen-plus', 'qwen-turbo'],
}
function modelHost(base: string) {
  try { return new URL(base).hostname.replace(/^dashscope-intl\./, 'dashscope.') } catch { return '' }
}
export function normalizeBubbleOpacity(value?: number) {
  return Number.isFinite(value) ? Math.min(100, Math.max(40, Math.round(value!))) : 100
}

export function canonicalModel(baseUrl: string, model: string) {
  return modelHost(baseUrl) === 'api.deepseek.com' &&
    ['deepseek-v4-flash', 'deepseek-chat', 'deepseek-reasoner'].includes(model.trim())
    ? 'deepseek-flash' : model
}

export function canDisableThinking(p: ModelProvider) {
  const host = modelHost(p.baseUrl)
  return Object.hasOwn(switchable, host) && [p.model, p.visionModel].some(m => switchable[host].includes(m?.trim() ?? ''))
}
export function modelCandidates(p: ModelProvider) {
  const host = modelHost(p.baseUrl)
  const preset = PROVIDER_PRESETS.find(item => modelHost(item.baseUrl) === host)
  const extra = host === 'dashscope.aliyuncs.com' ? ['qwen-vl-plus', 'qwen3-vl-plus', 'qwen-max']
    : host === 'open.bigmodel.cn' ? ['glm-4.5v', 'glm-4v-plus']
    : ['localhost', '127.0.0.1'].includes(host) ? ['qwen3:8b', 'llama3.2:latest'] : []
  return [...(Object.hasOwn(switchable, host) ? switchable[host] : []), ...extra, preset?.defaultModel, preset?.vlmModel].filter((s): s is string => Boolean(s))
}
export function extraError(raw?: string) {
  if (!raw?.trim()) return ''
  if (new TextEncoder().encode(raw).length > 65536) return '附加参数超过 64 KiB'
  try {
    const obj = JSON.parse(raw)
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      return ['messages', 'stream', 'model'].some(k => Object.hasOwn(obj, k)) ? '不能覆盖 messages、stream 或 model' : ''
    }
  } catch { /* incomplete draft */ }
  return '请填写有效的 JSON 对象'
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

export function isTraditionalEngineId(id: string | null | undefined): id is TraditionalEngineId {
  return Boolean(id && TRADITIONAL_ENGINE_IDS.has(id))
}

export function getTraditionalPreset(id: string | null | undefined): TraditionalEnginePreset | null {
  if (!id) return null
  return TRADITIONAL_ENGINE_PRESETS.find((item) => item.id === id) ?? null
}

export function traditionalSecretId(engineId: string): string | null {
  return getTraditionalPreset(engineId)?.secretProviderId ?? null
}

export function mergeTraditionalEngines(
  engines?: readonly TraditionalEngineConfig[] | null,
): TraditionalEngineConfig[] {
  const byId = new Map<string, TraditionalEngineConfig>()
  if (Array.isArray(engines)) {
    for (const item of engines) {
      if (item && typeof item.id === 'string') byId.set(item.id, item)
    }
  }
  const merged: TraditionalEngineConfig[] = TRADITIONAL_ENGINE_PRESETS.map((preset) => {
    const saved = byId.get(preset.id)
    if (!saved) {
      return {
        id: preset.id,
        kind: preset.kind,
        enabled: preset.defaultEnabled,
        appId: null,
        region: preset.defaultRegion ?? null,
        customEndpoint: null,
      }
    }
    return {
      id: preset.id,
      kind: saved.kind || preset.kind,
      enabled: Boolean(saved.enabled),
      appId: saved.appId ?? null,
      region: saved.region ?? preset.defaultRegion ?? null,
      customEndpoint: saved.customEndpoint ?? null,
    }
  })
  for (const [id, extra] of byId.entries()) {
    if (!TRADITIONAL_ENGINE_IDS.has(id)) merged.push(extra)
  }
  return merged
}

export function pickFallbackTraditionalEngineId(
  engines: readonly TraditionalEngineConfig[],
): string | null {
  const bing = engines.find((e) => e.id === 'bing' && e.enabled)
  if (bing) return bing.id
  const google = engines.find((e) => e.id === 'google' && e.enabled)
  if (google) return google.id
  return engines.find((e) => e.enabled)?.id ?? null
}

/**
 * Resolve the effective translator.
 * - Respects a valid explicit `activeTranslator` (enabled traditional engine or existing LLM provider).
 * - When an LLM provider is selected without a saved key (or `activeTranslator` is unset and no LLM key exists),
 *   falls back to keyless `bing` (or the first enabled traditional engine) when `allowKeylessFallback` is true.
 */
export function resolveActiveTranslator(
  config: Pick<AppConfig, 'providers' | 'activeId' | 'engines' | 'activeTranslator'>,
  secretStatus?: Readonly<Record<string, boolean>>,
  providerMeta?: Readonly<Record<string, ProviderMeta>>,
  options?: { fallbackToKeylessWhenUnconfigured?: boolean },
): ActiveTranslator {
  const engines = mergeTraditionalEngines(config.engines)
  const fallbackTraditionalId = pickFallbackTraditionalEngineId(engines)
  const explicit = config.activeTranslator

  const hasLlmCredential = (provider: Provider): boolean => {
    if (!providerRequiresApiKey(provider, providerMeta ? { ...providerMeta } : {})) return true
    if (!secretStatus) return false
    return Boolean(secretStatus[provider.id])
  }

  if (explicit) {
    if (explicit.kind === 'traditional') {
      const found = engines.find((e) => e.id === explicit.id && e.enabled)
      if (found) return { kind: 'traditional', id: found.id }
    } else if (explicit.kind === 'llm') {
      const provider = config.providers.find((p) => p.id === explicit.id)
      if (provider) {
        if (options?.fallbackToKeylessWhenUnconfigured && secretStatus && !hasLlmCredential(provider) && fallbackTraditionalId) {
          return { kind: 'traditional', id: fallbackTraditionalId }
        }
        return { kind: 'llm', id: provider.id }
      }
    }
  }

  const activeLlm = config.providers.find((p) => p.id === config.activeId) ?? null
  if (activeLlm && hasLlmCredential(activeLlm)) {
    return { kind: 'llm', id: activeLlm.id }
  }

  if (fallbackTraditionalId) {
    return { kind: 'traditional', id: fallbackTraditionalId }
  }

  if (activeLlm) return { kind: 'llm', id: activeLlm.id }
  if (config.providers[0]) return { kind: 'llm', id: config.providers[0].id }
  return { ...DEFAULT_ACTIVE_TRANSLATOR }
}

/**
 * Ensure `activeTranslator` satisfies backend `Models::validate()` invariants before saving.
 */
export function sanitizeActiveTranslator(
  config: Pick<AppConfig, 'providers' | 'activeId' | 'engines' | 'activeTranslator'>,
): ActiveTranslator | null {
  const engines = mergeTraditionalEngines(config.engines)
  const current = config.activeTranslator
  if (current?.kind === 'traditional') {
    if (engines.some((e) => e.id === current.id && e.enabled)) return current
  } else if (current?.kind === 'llm') {
    if (config.providers.some((p) => p.id === current.id)) return current
  }
  const fallbackTrad = pickFallbackTraditionalEngineId(engines)
  if (fallbackTrad) return { kind: 'traditional', id: fallbackTrad }
  const fallbackLlm = config.providers.find((p) => p.id === config.activeId)?.id ?? config.providers[0]?.id
  if (fallbackLlm) return { kind: 'llm', id: fallbackLlm }
  return null
}

export interface UnifiedTranslatorOption {
  value: string
  kind: TranslatorKind
  id: string
  label: string
  shortLabel: string
  groupLabel: '极速机翻' | '大模型'
  badgeText: string
  keyless: boolean
  ready: boolean
}

export function encodeTranslatorValue(translator: ActiveTranslator): string {
  return `${translator.kind}:${translator.id}`
}

export function decodeTranslatorValue(raw: string): ActiveTranslator | null {
  const idx = raw.indexOf(':')
  if (idx <= 0) return null
  const kind = raw.slice(0, idx)
  const id = raw.slice(idx + 1)
  if ((kind !== 'traditional' && kind !== 'llm') || !id) return null
  return { kind, id }
}

export function buildUnifiedTranslatorOptions(
  config: Pick<AppConfig, 'providers' | 'engines'>,
  providerMeta: Record<string, ProviderMeta>,
  secretStatus?: Readonly<Record<string, boolean>>,
): UnifiedTranslatorOption[] {
  const options: UnifiedTranslatorOption[] = []
  const engines = mergeTraditionalEngines(config.engines)

  for (const engine of engines) {
    if (!engine.enabled) continue
    const preset = getTraditionalPreset(engine.id)
    const label = preset?.label ?? engine.id
    const shortLabel = preset?.shortLabel ?? label
    const keyless = Boolean(preset?.keyless)
    const secretId = preset?.secretProviderId ?? null
    const hasKey = keyless || (secretId ? Boolean(secretStatus?.[secretId]) : false)
    const hasAppId = !preset?.requiresAppId || Boolean(engine.appId?.trim())
    options.push({
      value: encodeTranslatorValue({ kind: 'traditional', id: engine.id }),
      kind: 'traditional',
      id: engine.id,
      label: keyless ? `${label}（免 Key · 极速机翻）` : `${label}（极速机翻）`,
      shortLabel,
      groupLabel: '极速机翻',
      badgeText: keyless ? '免 Key · 极速机翻' : '极速机翻',
      keyless,
      ready: hasKey && hasAppId,
    })
  }

  for (const provider of config.providers) {
    const baseLabel = inferProviderLabel(provider, providerMeta)
    const needsKey = providerRequiresApiKey(provider, providerMeta)
    const hasKey = !needsKey || Boolean(secretStatus?.[provider.id])
    options.push({
      value: encodeTranslatorValue({ kind: 'llm', id: provider.id }),
      kind: 'llm',
      id: provider.id,
      label: `${baseLabel} · ${provider.model}（大模型）`,
      shortLabel: provider.model || baseLabel,
      groupLabel: '大模型',
      badgeText: '大模型',
      keyless: !needsKey,
      ready: hasKey,
    })
  }

  return options
}

export function getTranslatorDisplayName(
  translator: ActiveTranslator | null | undefined,
  config: Pick<AppConfig, 'providers'>,
  providerMeta: Record<string, ProviderMeta>,
): { label: string; kindTag: string; keyless: boolean } {
  if (!translator) {
    return { label: '微软 Bing 翻译', kindTag: '极速机翻', keyless: true }
  }
  if (translator.kind === 'traditional') {
    const preset = getTraditionalPreset(translator.id)
    return {
      label: preset?.label ?? translator.id,
      kindTag: preset?.keyless ? '极速机翻 · 免 Key' : '极速机翻',
      keyless: Boolean(preset?.keyless),
    }
  }
  const provider = config.providers.find((p) => p.id === translator.id)
  if (!provider) {
    return { label: translator.id, kindTag: '大模型', keyless: false }
  }
  return {
    label: `${inferProviderLabel(provider, providerMeta)} · ${provider.model}`,
    kindTag: '大模型',
    keyless: !providerRequiresApiKey(provider, providerMeta),
  }
}

export const ONBOARDING_STEPS = ['shortcuts', 'engine', 'try'] as const
export type OnboardingStep = 0 | 1 | 2

export function onboardingStorageFailure(action: 'skip' | 'tray' | 'capture', desktop: boolean, reason: string) {
  const dismiss = !desktop && action === 'skip'
  return {
    dismiss,
    message: dismiss ? '浏览器存储不可用，仅本次跳过引导，引导状态未保存。' : `保存引导状态失败：${reason}`,
  }
}

export function nextOnboardingStep(step: OnboardingStep): OnboardingStep {
  return (step < 2 ? step + 1 : 2) as OnboardingStep
}

export function prevOnboardingStep(step: OnboardingStep): OnboardingStep {
  return (step > 0 ? step - 1 : 0) as OnboardingStep
}

export function shouldShowOnboarding(
  settings: Pick<AppSettings, 'onboardingCompleted'>,
  search = '',
  hash = '',
): boolean {
  const queryFromHash = hash.includes('?') ? hash.slice(hash.indexOf('?') + 1) : ''
  const searchParams = new URLSearchParams(search)
  const hashParams = new URLSearchParams(queryFromHash)
  if (searchParams.get('onboarding') === '1' || hashParams.get('onboarding') === '1') {
    return true
  }
  return settings.onboardingCompleted === false
}

export function detectShortcutDuplicates(shortcuts: readonly Shortcut[]): Set<Action> {
  const seen = new Map<string, Action[]>()
  for (const item of shortcuts) {
    const key = item.accelerator.trim().toLowerCase()
    if (!key) continue
    const list = seen.get(key) ?? []
    list.push(item.action)
    seen.set(key, list)
  }
  const duplicates = new Set<Action>()
  for (const actions of seen.values()) {
    if (actions.length > 1) {
      for (const action of actions) duplicates.add(action)
    }
  }
  return duplicates
}
