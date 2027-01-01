import { SNAPINK_VERSION } from '../engine/updaterSession'
import type {
  Diagnostics,
  FeedbackInput,
  FeedbackKind,
  UpdateCheckResult,
  UpdaterInput,
  UpdaterInstallInput,
  UpdaterProgress,
} from '../types/ipc'
import { call, isTauri, onEvent } from './client'

export async function checkUpdate(input: UpdaterInput): Promise<UpdateCheckResult> {
  if (isTauri()) return call('updater_check', input)
  return {
    status: 'unconfigured',
    currentVersion: SNAPINK_VERSION,
    error: '浏览器预览未配置更新公钥，请在桌面版中检查更新。',
  }
}

export async function installUpdate(
  input: UpdaterInstallInput,
  onProgress: (event: UpdaterProgress) => void,
  signal: AbortSignal,
): Promise<void> {
  if (!isTauri()) throw new Error('请在桌面版中安装更新。')
  // Attach before invoking, even for a cached download. Aborting detaches only
  // the UI, it does not cancel an installation already started by the backend.
  let disposed = false
  const off = await onEvent('updater:progress', (event) => {
    if (!disposed && !signal.aborted && event?.requestId === input.requestId) onProgress(event)
  })
  function dispose() {
    if (disposed) return
    disposed = true
    void Promise.resolve(off()).catch(() => {})
  }
  try {
    if (signal.aborted) return
    signal.addEventListener('abort', dispose, { once: true })
    await call('updater_install', input)
  } finally {
    signal.removeEventListener('abort', dispose)
    dispose()
  }
}

function previewDiagnostics(): Diagnostics {
  return {
    appVersion: SNAPINK_VERSION,
    os: 'Browser',
    arch: 'unknown',
    monitors: [],
    activeTranslator: 'unknown',
    ocrProfile: 'mobile',
    markdown: `### SnapInk v${SNAPINK_VERSION} · 浏览器预览\n\n预览模式不采集设备信息，请在桌面版中查看完整诊断。`,
  }
}

export async function collectDiagnostics(): Promise<Diagnostics> {
  return isTauri() ? call('diagnostics_collect') : previewDiagnostics()
}

export const PREVIEW_FEEDBACK_NOTICE = '浏览器预览未配置可信的 GitHub 仓库，无法打开反馈页。仍可在本地预览和复制诊断信息。'

export function feedbackInput(kind: FeedbackKind, desktop: boolean): FeedbackInput | null {
  return desktop ? { kind, includeDiagnostics: kind === 'bug' } : null
}

export async function openFeedbackIssue(kind: FeedbackKind): Promise<{ url: string }> {
  const input = feedbackInput(kind, isTauri())
  if (!input) throw new Error(PREVIEW_FEEDBACK_NOTICE)
  return call('feedback_open_issue', input)
}
