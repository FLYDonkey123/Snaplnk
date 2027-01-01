import type { ActiveTranslator, BubbleSession } from '../types/ipc'
import { mergeTraditionalEngines, type AppConfig } from './configModel'
import { cancelStream, createInitialStreamState, type StreamState } from './translateSession'

export interface BubbleSessionGuardState {
  sessionId: string | null
  sessionSeq: number
  pushSeq: number
  notice?: string
  sourceText: string
  x: number
  y: number
  stream: StreamState
}

export interface AcceptBubbleOptions {
  source?: 'push' | 'pull'
  pullStartPushSeq?: number
}

export function createInitialBubbleState(): BubbleSessionGuardState {
  return {
    sessionId: null,
    sessionSeq: 0,
    pushSeq: 0,
    sourceText: '',
    x: 0,
    y: 0,
    stream: createInitialStreamState(),
  }
}

/**
 * Accept an incoming `bubble:session` push or `bubble_get_session()` pull.
 * - Drops late `pull` responses whenever a `push` arrived after the pull began (`pushSeq > pullStartPushSeq`).
 * - Deduplicates identical sessionId so cold-start push + pull never double-translates.
 * - Bumps `sessionSeq` on every genuinely new session so stale async responses are dropped.
 */
export function acceptBubbleSession(
  current: BubbleSessionGuardState,
  incoming: BubbleSession | null | undefined,
  options?: AcceptBubbleOptions,
): { state: BubbleSessionGuardState; accepted: boolean; cancelledRequestId: string | null } {
  if (!incoming || typeof incoming.sessionId !== 'string' || !incoming.sessionId.trim()) {
    return { state: current, accepted: false, cancelledRequestId: null }
  }
  const source = options?.source ?? 'push'
  if (source === 'pull') {
    const startPushSeq = options?.pullStartPushSeq ?? 0
    if (current.pushSeq > startPushSeq) {
      return { state: current, accepted: false, cancelledRequestId: null }
    }
  }
  if (current.sessionId === incoming.sessionId) {
    if (source === 'push') {
      return {
        state: { ...current, pushSeq: current.pushSeq + 1 },
        accepted: false,
        cancelledRequestId: null,
      }
    }
    return { state: current, accepted: false, cancelledRequestId: null }
  }
  const cancelledRequestId = current.stream.activeRequestId
  return {
    state: {
      sessionId: incoming.sessionId,
      sessionSeq: current.sessionSeq + 1,
      pushSeq: source === 'push' ? current.pushSeq + 1 : current.pushSeq,
      notice: incoming.notice,
      sourceText: incoming.notice ? '' : incoming.text ?? '',
      x: Number.isFinite(incoming.x) ? incoming.x : 0,
      y: Number.isFinite(incoming.y) ? incoming.y : 0,
      stream: createInitialStreamState(),
    },
    accepted: true,
    cancelledRequestId,
  }
}

/**
 * Immediately invalidate the active bubble session (e.g. on close, Esc, or expand)
 * so any in-flight config load or async translation start aborts cleanly.
 */
export function invalidateBubbleSession(
  current: BubbleSessionGuardState,
): { state: BubbleSessionGuardState; cancelledRequestId: string | null } {
  const cancelledRequestId = current.stream.activeRequestId
  return {
    state: {
      ...current,
      sessionId: null,
      sessionSeq: current.sessionSeq + 1,
      stream: cancelStream(current.stream),
    },
    cancelledRequestId,
  }
}

export function isCurrentBubbleSession(
  current: Pick<BubbleSessionGuardState, 'sessionId' | 'sessionSeq'>,
  sessionId: string | null,
  sessionSeq: number,
): boolean {
  return Boolean(sessionId) && current.sessionId === sessionId && current.sessionSeq === sessionSeq
}

/**
 * Merge ONLY translator-engine selection fields onto the freshest disk config
 * so concurrent settings edits (such as `ocrProfile`) are never rolled back.
 */
export function mergeBubbleTranslatorConfig(
  latest: AppConfig,
  next: ActiveTranslator,
): AppConfig {
  const nextEngines =
    next.kind === 'traditional'
      ? mergeTraditionalEngines(latest.engines).map((item) =>
          item.id === next.id ? { ...item, enabled: true } : item,
        )
      : latest.engines
  return {
    ...latest,
    engines: nextEngines,
    activeTranslator: next,
    ...(next.kind === 'llm' ? { activeId: next.id } : {}),
  }
}
