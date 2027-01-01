import type { Diagnostics, UpdateCheckResult, UpdaterInput, UpdaterInstallInput, UpdaterProgress } from '../types/ipc'
import { version } from '../../package.json'
import { normalizeProgress } from './ocrSession'

export const SNAPINK_VERSION = version
export const SNAPINK_NAME = `SnapInk（瞬墨）v${SNAPINK_VERSION}`

export type UpdateState =
  | { status: 'idle' | 'up_to_date' | 'done' }
  | { status: 'checking'; requestId: string }
  | { status: 'available'; version: string; notes: string; publishedAt?: string | null; mirrorUrl: string | null }
  | { status: 'downloading' | 'installing'; requestId: string; progress: number; downloadedBytes: number; totalBytes: number | null }
  | { status: 'unconfigured' | 'error'; message: string }

type UpdateAction =
  | { type: 'reset' }
  | { type: 'check' | 'install' | 'installed'; requestId: string }
  | { type: 'checked'; requestId: string; result: UpdateCheckResult; mirrorUrl: string | null }
  | { type: 'progress'; event: UpdaterProgress }
  | { type: 'failed'; requestId: string; message: string }

export function createCheckInput(mirrorUrl: string | null): UpdaterInput {
  return { requestId: crypto.randomUUID(), mirrorUrl }
}

export function createInstallInput(release: Extract<UpdateState, { status: 'available' }>): UpdaterInstallInput {
  return { requestId: crypto.randomUUID(), mirrorUrl: release.mirrorUrl, expectedVersion: release.version }
}

function installFailure(reason: string): UpdateState {
  const message = reason.trim() || '安装更新失败。'
  return {
    status: 'error',
    message: /(?:再次|重新)检查/.test(message) && message.includes('确认')
      ? message
      : `${message.replace(/[。.!！]?$/, '。')}请重新检查更新并确认版本。`,
  }
}

export function isInstalling(state: UpdateState): state is Extract<UpdateState, { status: 'installing' | 'downloading' }> {
  return state.status === 'downloading' || state.status === 'installing'
}

export function updateReducer(state: UpdateState, action: UpdateAction): UpdateState {
  switch (action.type) {
    case 'reset':
    case 'check':
      if (isInstalling(state) || state.status === 'checking') return state
      return action.type === 'check' ? { status: 'checking', requestId: action.requestId } : { status: 'idle' }
    case 'checked': {
      if (state.status !== 'checking' || state.requestId !== action.requestId) return state
      const { status, latestVersion, notes, publishedAt, error } = action.result
      if (status === 'up_to_date') return { status }
      if (status === 'unconfigured') {
        return { status, message: error?.trim() || '此版本未配置更新签名公钥，暂时无法自动更新。' }
      }
      if (status === 'available' && latestVersion?.trim()) {
        return {
          status,
          // The backend compares the exact release string on its second check.
          version: latestVersion,
          notes: notes?.trim() || '此版本未提供更新日志。',
          publishedAt,
          mirrorUrl: action.mirrorUrl,
        }
      }
      return { status: 'error', message: error?.trim() || '检查更新失败，请稍后重试。' }
    }
    case 'install':
      if (state.status !== 'available') return state
      return { status: 'downloading', requestId: action.requestId, downloadedBytes: 0, totalBytes: null, progress: 0 }
    case 'progress': {
      if (!isInstalling(state) || state.requestId !== action.event.requestId) return state
      const { stage, downloadedBytes, totalBytes, progress, error } = action.event
      if (stage === 'error') return installFailure(error ?? '')
      // A done notification alone cannot confirm the installer launched.
      const status = stage === 'done' ? 'installing' : stage
      if (state.status === 'installing' && stage === 'downloading') return state
      const downloaded = Number.isFinite(downloadedBytes)
        ? Math.max(state.downloadedBytes, downloadedBytes)
        : state.downloadedBytes
      const total = totalBytes && Number.isFinite(totalBytes) && totalBytes > 0 ? totalBytes : state.totalBytes
      const fraction = total ? Math.min(1, downloaded / total) : normalizeProgress(progress)
      return {
        status,
        requestId: state.requestId,
        downloadedBytes: downloaded,
        totalBytes: total,
        progress: status === 'installing' ? 1 : Math.max(state.progress, fraction),
      }
    }
    case 'installed':
      return isInstalling(state) && state.requestId === action.requestId ? { status: 'done' } : state
    case 'failed':
      if (!('requestId' in state) || state.requestId !== action.requestId) return state
      return isInstalling(state) ? installFailure(action.message) : { status: 'error', message: action.message }
  }
}

// Only the backend's redacted Markdown is intended for display and the clipboard.
// Never serialize the IPC response, settings or any raw error as a fallback.
export function diagnosticMarkdown(report: Diagnostics): string {
  return typeof report.markdown === 'string' ? report.markdown.trim() : ''
}
