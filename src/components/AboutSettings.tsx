import { useEffect, useReducer, useRef, useState } from 'react'
import mit from '../../LICENSE?raw'
import licenses from '../../THIRD_PARTY_LICENSES.md?url'
import notices from '../../src-tauri/THIRD_PARTY_NOTICES.txt?url'
import type { AppSettings, SettingsUpdateInput } from '../engine/configModel'
import { formatBytes } from '../engine/ocrSession'
import {
  createCheckInput,
  createInstallInput,
  diagnosticMarkdown,
  isInstalling,
  SNAPINK_NAME,
  updateReducer,
  type UpdateState,
} from '../engine/updaterSession'
import { errorText, isTauri } from '../ipc/client'
import { checkUpdate, collectDiagnostics, installUpdate, openFeedbackIssue, PREVIEW_FEEDBACK_NOTICE } from '../ipc/updater'
import type { FeedbackKind } from '../types/ipc'
import { ToolIcon } from './icons'

interface AboutSettingsProps {
  active: boolean
  loaded: boolean
  settings: AppSettings
  syncSettings: (patch?: SettingsUpdateInput) => Promise<AppSettings>
  notify: (message: string) => void
}

export function AboutSettings({ active, loaded, settings, syncSettings, notify }: AboutSettingsProps) {
  const [state, dispatch] = useReducer(updateReducer, { status: 'idle' })
  const [draft, setDraft] = useState<string>()
  const [pending, setPending] = useState(false)
  const [saveError, setSaveError] = useState('')
  const installation = useRef<AbortController | null>(null)
  const mirror = draft ?? settings.updateMirrorUrl ?? ''
  const dirty = (mirror.trim() || null) !== settings.updateMirrorUrl
  const busy = !loaded || pending || state.status === 'checking' || isInstalling(state)

  useEffect(() => () => installation.current?.abort(), [])

  useEffect(() => {
    if (state.status === 'available' && state.mirrorUrl !== settings.updateMirrorUrl) {
      dispatch({ type: 'reset' })
    }
  }, [settings.updateMirrorUrl, state])

  // Keep the operation alive when switching settings tabs.
  if (!active) return null

  async function syncPreferences(patch?: SettingsUpdateInput) {
    setPending(true)
    setSaveError('')
    try {
      const next = await syncSettings(patch)
      if (patch?.updateMirrorUrl !== undefined) {
        setDraft(undefined)
        notify(next.updateMirrorUrl ? '已保存更新镜像' : '已恢复从 GitHub 直接下载')
      }
      return next
    } catch (error) {
      setSaveError(`${patch ? '保存' : '读取'}更新设置失败，${errorText(error)}`)
      return null
    } finally {
      setPending(false)
    }
  }

  async function check() {
    dispatch({ type: 'reset' })
    // A clean form may still show an older render than the persisted settings.
    const prefs = await syncPreferences(dirty ? { updateMirrorUrl: mirror.trim() || null } : undefined)
    if (!prefs) return
    const mirrorUrl = prefs.updateMirrorUrl
    const input = createCheckInput(mirrorUrl)
    dispatch({ type: 'check', requestId: input.requestId })
    try {
      const result = await checkUpdate(input)
      dispatch({ type: 'checked', requestId: input.requestId, result, mirrorUrl })
    } catch (error) {
      dispatch({ type: 'failed', requestId: input.requestId, message: `检查更新失败，${errorText(error)}` })
    }
  }

  async function install() {
    if (state.status !== 'available' || state.mirrorUrl !== settings.updateMirrorUrl || installation.current) return
    const input = createInstallInput(state)
    const controller = new AbortController()
    installation.current = controller
    // A terminal progress event can arrive before the IPC promise settles.
    setPending(true)
    dispatch({ type: 'install', requestId: input.requestId })
    try {
      await installUpdate(
        input,
        (event) => dispatch({ type: 'progress', event }),
        controller.signal,
      )
      if (!controller.signal.aborted) dispatch({ type: 'installed', requestId: input.requestId })
    } catch (error) {
      dispatch({ type: 'failed', requestId: input.requestId, message: `安装更新失败，${errorText(error)}` })
    } finally {
      installation.current = null
      setPending(false)
    }
  }

  return (
    <div className="settings-section about-settings">
      <div className="section-head">
        <div>
          <h2>关于与更新</h2>
          <p>瞬墨是一款开源桌面工具，支持截屏贴图、屏幕批注、离线 OCR 和翻译。</p>
        </div>
      </div>

      <section className="settings-card glass" aria-label="自动更新">
        <div className="about-meta-row">
          <div className="about-title">
            <h3 className="card-title">{SNAPINK_NAME}</h3>
            <LicenseViewer />
          </div>
          <button
            type="button"
            className={state.status === 'available' ? 'btn' : 'btn primary'}
            disabled={busy}
            onClick={() => void check()}
          >
            <ToolIcon name="refresh" />
            {state.status === 'checking' ? '检查中…' : dirty ? '保存并检查更新' : '检查更新'}
          </button>
        </div>
        <UpdateStatus state={state} onInstall={install} disabled={busy} />

        <div className="setting-row update-preference">
          <div>
            <div className="shortcut-name">启动时自动检查更新</div>
            <p className="field-hint">发现新版本时在托盘菜单中提示，确认后才会下载安装。</p>
          </div>
          <button
            type="button"
            role="switch"
            className="toggle-switch"
            aria-label="启动时自动检查更新"
            aria-checked={settings.autoCheckUpdate}
            disabled={busy}
            onClick={() => void syncPreferences({ autoCheckUpdate: !settings.autoCheckUpdate })}
          >
            <i />
          </button>
        </div>

        <form
          className="field"
          noValidate
          onSubmit={(event) => {
            event.preventDefault()
            if (!busy && dirty) void syncPreferences({ updateMirrorUrl: mirror.trim() || null })
          }}
        >
          <label htmlFor="update-mirror">GitHub 镜像/代理前缀（可选）</label>
          <div className="secret-row">
            <input
              id="update-mirror"
              className="ui-input"
              type="url"
              autoComplete="off"
              spellCheck={false}
              placeholder="https://mirror.example.com/"
              aria-describedby="update-mirror-hint"
              value={mirror}
              disabled={busy}
              onChange={(event) => {
                setDraft(event.target.value)
                setSaveError('')
                dispatch({ type: 'reset' })
              }}
            />
            <button type="submit" className="btn" disabled={busy || !dirty}>保存</button>
          </div>
          <span className="field-hint" id="update-mirror-hint">
            HTTPS 前缀用于下载 latest.json 和安装包。留空后保存即可恢复直连 GitHub。
          </span>
        </form>
        {saveError && <div className="alert-banner" role="alert">{saveError}</div>}
      </section>

      <FeedbackCard notify={notify} />
    </div>
  )
}

const documents = [
  { label: 'MIT', url: '' },
  { label: '第三方许可', url: licenses },
  { label: '第三方声明', url: notices },
]

function LicenseViewer() {
  const trigger = useRef<HTMLButtonElement>(null)
  const dialog = useRef<HTMLDialogElement>(null)
  const [index, select] = useState(0)
  const [body, setBody] = useState('')
  useEffect(() => {
    if (!index) return
    const controller = new AbortController()
    void fetch(documents[index].url, { signal: controller.signal })
      .then(response => {
        if (!response.ok) throw new Error()
        return response.text()
      })
      .then(text => { if (!controller.signal.aborted) setBody(text) })
      .catch(() => { if (!controller.signal.aborted) setBody('无法读取本地许可文件') })
    return () => controller.abort()
  }, [index])

  return <>
    <button type="button" className="badge accent" ref={trigger} aria-haspopup="dialog"
      onClick={() => dialog.current?.showModal()}>MIT 开源许可</button>
    <dialog ref={dialog} className="license-dialog" aria-label="开源许可"
      onClose={() => { select(0); setBody(''); trigger.current?.focus() }}>
      <div className="action-row">
        {documents.map(({ label }, i) => (
          <button key={label} type="button" aria-pressed={index === i} className={index === i ? 'btn primary' : 'btn'}
            onClick={() => { if (i !== index) { setBody(''); select(i) } }}>{label}</button>
        ))}
        <button type="button" className="btn" onClick={() => dialog.current?.close()}>关闭</button>
      </div>
      <pre key={index} className="about-text" tabIndex={0}>{index ? body || '正在读取…' : mit}</pre>
    </dialog>
  </>
}

function UpdateStatus({ state, onInstall, disabled }: {
  state: UpdateState
  onInstall: () => void
  disabled: boolean
}) {
  switch (state.status) {
    case 'idle':
    case 'checking':
      return null
    case 'up_to_date':
    case 'done':
      return (
        <div className="update-notice success" role="status">
          <ToolIcon name="check" />
          {state.status === 'done' ? '更新已移交安装程序，请按提示完成安装。' : '已是最新版'}
        </div>
      )
    case 'unconfigured':
    case 'error':
      return (
        <div className={`update-notice ${state.status}`} role="alert">
          <ToolIcon name="alert" />
          <span>{state.message}</span>
        </div>
      )
    case 'available':
      return (
        <div className="release-preview">
          <div className="about-meta-row">
            <strong role="status">发现新版本 v{state.version.replace(/^v/i, '')}</strong>
            {state.publishedAt && <span className="field-hint">{state.publishedAt.slice(0, 10)} 发布</span>}
          </div>
          <pre className="about-text" aria-label="更新日志" tabIndex={0}>{state.notes}</pre>
          <button type="button" className="btn primary" disabled={disabled} onClick={onInstall}>
            <ToolIcon name="download" />
            立即下载并重启安装
          </button>
        </div>
      )
    case 'downloading':
    case 'installing': {
      const percent = Math.round(state.progress * 100)
      const indeterminate = !state.totalBytes && !state.progress
      return (
        <div className="update-progress">
          <div className="about-meta-row">
            <span>
              {state.status === 'installing' ? '正在启动安装程序…' : '正在下载更新…'}
              {!indeterminate && ` ${percent}%`}
            </span>
            <span className="field-hint">
              {state.downloadedBytes > 0 ? formatBytes(state.downloadedBytes) : state.totalBytes ? '0 B' : ''}
              {state.totalBytes && ` / ${formatBytes(state.totalBytes)}`}
            </span>
          </div>
          <progress aria-label="下载更新" max={100} value={indeterminate ? undefined : percent} />
        </div>
      )
    }
  }
}

function FeedbackCard({ notify }: Pick<AboutSettingsProps, 'notify'>) {
  const desktop = isTauri()
  const [opening, setOpening] = useState<FeedbackKind | null>(null)
  const [expanded, setExpanded] = useState(false)
  const [issueError, setIssueError] = useState('')

  async function openIssue(kind: FeedbackKind) {
    setOpening(kind)
    setIssueError('')
    try {
      await openFeedbackIssue(kind)
    } catch (error) {
      setIssueError(`无法打开 GitHub Issues，${errorText(error)}`)
    } finally {
      setOpening(null)
    }
  }

  return (
    <section className="settings-card glass" aria-labelledby="feedback-title">
      <h3 className="card-title" id="feedback-title">问题反馈</h3>
      <p className="card-desc">
        {desktop ? '将在默认浏览器中打开 GitHub Issues。你可以先检查和编辑内容，再提交公开反馈。' : PREVIEW_FEEDBACK_NOTICE}
      </p>
      <div className="action-row">
        <button type="button" className="btn" disabled={!desktop || !!opening} onClick={() => void openIssue('bug')}>
          <ToolIcon name="bug" />
          {opening === 'bug' ? '正在打开…' : '反馈 Bug（附脱敏诊断）'}
        </button>
        <button type="button" className="btn" disabled={!desktop || !!opening} onClick={() => void openIssue('feature')}>
          <ToolIcon name="sparkles" />
          {opening === 'feature' ? '正在打开…' : '提交功能建议'}
        </button>
      </div>
      {issueError && <div className="alert-banner" role="alert">{issueError}</div>}
      <details className="diagnostics" onToggle={(event) => setExpanded(event.currentTarget.open)}>
        <summary>
          <ToolIcon name="shield" />
          预览 / 复制脱敏诊断信息
          <ToolIcon name="chevron-right" />
        </summary>
        <p className="card-desc">
          仅含版本、系统、显示器规格、翻译引擎类型、OCR 档位及近期崩溃摘要，不含任何 API Key 与个人内容。
        </p>
        {expanded && <DiagnosticPreview notify={notify} />}
      </details>
    </section>
  )
}

function DiagnosticPreview({ notify }: Pick<AboutSettingsProps, 'notify'>) {
  const [markdown, setMarkdown] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    void collectDiagnostics().then(
      (report) => { if (alive) setMarkdown(diagnosticMarkdown(report)) },
      () => { if (alive) setMarkdown('') },
    )
    return () => { alive = false }
  }, [])

  async function copy() {
    if (!markdown) return
    try {
      await navigator.clipboard.writeText(markdown)
      notify('已复制脱敏诊断信息')
    } catch {
      notify('无法访问剪贴板，请选中诊断信息手动复制')
    }
  }

  if (markdown === null) return <p className="card-desc" role="status">正在读取诊断信息…</p>
  if (!markdown) return <p className="alert-banner" role="alert">无法读取诊断信息，请收起后重新展开。</p>
  return (
    <>
      <pre className="about-text" tabIndex={0}>{markdown}</pre>
      <button type="button" className="btn" onClick={() => void copy()}>
        <ToolIcon name="copy" />
        复制脱敏诊断信息
      </button>
    </>
  )
}
