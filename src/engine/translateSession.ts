import type { ErrorCode, StreamChunk } from '../types/ipc'

export type TargetLanguageCode = 'zh-CN' | 'en' | 'ja' | 'ko' | 'fr' | 'de'
export type SourceLanguageCode = 'auto' | TargetLanguageCode

export interface LanguageOption<T extends string = string> {
  code: T
  label: string
}

export const TARGET_LANGUAGES: readonly LanguageOption<TargetLanguageCode>[] = [
  { code: 'zh-CN', label: '简体中文' },
  { code: 'en', label: 'English' },
  { code: 'ja', label: '日本語' },
  { code: 'ko', label: '한국어' },
  { code: 'fr', label: 'Français' },
  { code: 'de', label: 'Deutsch' },
]

export const SOURCE_LANGUAGES: readonly LanguageOption<SourceLanguageCode>[] = [
  { code: 'auto', label: '自动检测' },
  ...TARGET_LANGUAGES,
]

export interface StreamState {
  activeRequestId: string | null
  streaming: boolean
  output: string
  error: string | null
  errorCode: ErrorCode | null
}

export interface TranslationHistoryItem {
  id: string
  sourceLang: SourceLanguageCode
  targetLang: TargetLanguageCode
  sourceText: string
  translatedText: string
  providerId: string
  modelLabel: string
  createdAt: number
}

export const HISTORY_LIMIT = 30
const HISTORY_STORAGE_KEY = 'snapink.translate.history'

export function normalizeTargetLanguage(code: string | null | undefined): TargetLanguageCode {
  if (TARGET_LANGUAGES.some((item) => item.code === code)) return code as TargetLanguageCode
  return 'zh-CN'
}

export function languageLabel(code: string): string {
  return SOURCE_LANGUAGES.find((item) => item.code === code)?.label ?? code
}

/**
 * Swap source and target languages cleanly while ensuring target never becomes 'auto'.
 */
export function swapLanguages(
  source: SourceLanguageCode,
  target: TargetLanguageCode,
): { source: SourceLanguageCode; target: TargetLanguageCode } {
  if (source === 'auto') {
    return {
      source: target,
      target: target === 'zh-CN' ? 'en' : 'zh-CN',
    }
  }
  return {
    source: target,
    target: source,
  }
}

export function createInitialStreamState(): StreamState {
  return {
    activeRequestId: null,
    streaming: false,
    output: '',
    error: null,
    errorCode: null,
  }
}

export function beginStream(requestId: string): StreamState {
  return {
    activeRequestId: requestId,
    streaming: true,
    output: '',
    error: null,
    errorCode: null,
  }
}

/**
 * Apply an incoming SSE chunk only when its requestId matches the active stream.
 * Stale or post-cancellation chunks are silently discarded.
 */
export function applyStreamChunk(state: StreamState, chunk: StreamChunk): StreamState {
  if (!state.activeRequestId || chunk.requestId !== state.activeRequestId) {
    return state
  }
  const output = chunk.delta ? state.output + chunk.delta : state.output
  if (chunk.error) {
    return {
      activeRequestId: null,
      streaming: false,
      output,
      error: chunk.error.message || '翻译请求失败',
      errorCode: chunk.error.code,
    }
  }
  if (chunk.done) {
    return {
      activeRequestId: null,
      streaming: false,
      output,
      error: null,
      errorCode: null,
    }
  }
  return {
    ...state,
    output,
  }
}

const VALID_ERROR_CODES = new Set<ErrorCode>([
  'invalidInput',
  'notFound',
  'unsupported',
  'conflict',
  'unauthorized',
  'cancelled',
  'internal',
])

export function extractErrorCode(error: unknown): ErrorCode {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code: unknown }).code
    if (typeof code === 'string' && VALID_ERROR_CODES.has(code as ErrorCode)) {
      return code as ErrorCode
    }
  }
  return 'internal'
}

export function resolveActiveProviderId(
  providers: readonly { id: string }[],
  activeId: string | null | undefined,
  previousId?: string | null,
): string {
  if (activeId && providers.some((item) => item.id === activeId)) return activeId
  if (previousId && providers.some((item) => item.id === previousId)) return previousId
  return providers[0]?.id ?? ''
}

export function failStream(
  state: StreamState,
  requestId: string,
  message: string,
  code: ErrorCode,
): StreamState {
  if (!state.activeRequestId || state.activeRequestId !== requestId) {
    return state
  }
  return {
    activeRequestId: null,
    streaming: false,
    output: state.output,
    error: message,
    errorCode: code,
  }
}

export function cancelStream(state: StreamState): StreamState {
  if (!state.streaming && !state.activeRequestId) return state
  return {
    ...state,
    activeRequestId: null,
    streaming: false,
  }
}

export function pushTranslationHistory(
  items: readonly TranslationHistoryItem[],
  entry: TranslationHistoryItem,
  limit = HISTORY_LIMIT,
): TranslationHistoryItem[] {
  const max = Math.max(1, limit)
  const trimmedSource = entry.sourceText.trim()
  const trimmedOutput = entry.translatedText.trim()
  if (!trimmedSource || !trimmedOutput) return [...items].slice(0, max)
  const filtered = items.filter(
    (existing) =>
      !(
        existing.sourceText === entry.sourceText &&
        existing.targetLang === entry.targetLang &&
        existing.translatedText === entry.translatedText
      ),
  )
  return [entry, ...filtered].slice(0, max)
}

export function readTranslationHistory(): TranslationHistoryItem[] {
  try {
    const raw = localStorage.getItem(HISTORY_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return (parsed as TranslationHistoryItem[])
      .filter((item) => item && typeof item.id === 'string' && typeof item.sourceText === 'string' && typeof item.translatedText === 'string')
      .slice(0, HISTORY_LIMIT)
  } catch {
    return []
  }
}

export function saveTranslationHistory(items: readonly TranslationHistoryItem[]): void {
  try {
    localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(items.slice(0, HISTORY_LIMIT)))
  } catch {
    // Ignore storage errors
  }
}
