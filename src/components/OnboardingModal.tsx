import { useEffect, useMemo, useState } from 'react'
import {
  ACTION_META,
  detectShortcutDuplicates,
  formatKeyToAccelerator,
  getTranslatorDisplayName,
  inferProviderLabel,
  nextOnboardingStep,
  prevOnboardingStep,
  providerRequiresApiKey,
  type ActiveTranslator,
  type AppConfig,
  type ExtendedConfigMeta,
  type OnboardingStep,
} from '../engine/configModel'
import type { Action, Shortcut } from '../types/ipc'
import { ToolIcon } from './icons'

export interface OnboardingModalProps {
  open: boolean
  shortcuts: readonly Shortcut[]
  conflictActions: ReadonlySet<Action>
  conflictBanner: string | null
  errorMessage?: string | null
  config: AppConfig
  meta: ExtendedConfigMeta
  secretStatus: Readonly<Record<string, boolean>>
  selectedTranslator: ActiveTranslator
  onUpdateShortcut: (action: Action, accelerator: string) => Promise<boolean>
  onSelectTranslator: (translator: ActiveTranslator) => Promise<void>
  onFinish: (action: 'capture' | 'tray' | 'skip') => Promise<void>
}

const STEP_META: readonly { title: string; subtitle: string }[] = [
  { title: '确认快捷键', subtitle: '核对核心全局热键，遇冲突可当场改键' },
  { title: '选择翻译引擎', subtitle: '默认免 Key 开箱即用，随时可切换大模型' },
  { title: '立即体验', subtitle: '一切就绪，试截一张图或静默驻留托盘' },
]

export function OnboardingModal({
  open,
  shortcuts,
  conflictActions,
  conflictBanner,
  errorMessage,
  config,
  meta,
  secretStatus,
  selectedTranslator,
  onUpdateShortcut,
  onSelectTranslator,
  onFinish,
}: OnboardingModalProps) {
  const [step, setStep] = useState<OnboardingStep>(0)
  const [recordingAction, setRecordingAction] = useState<Action | null>(null)
  const [submitting, setSubmitting] = useState(false)

  useEffect(() => {
    if (open) {
      setStep(0)
      setRecordingAction(null)
      setSubmitting(false)
    }
  }, [open])

  useEffect(() => {
    if (!open || !recordingAction) return
    const onKeyDown = (event: KeyboardEvent) => {
      event.preventDefault()
      event.stopPropagation()
      if (event.key === 'Escape') {
        setRecordingAction(null)
        return
      }
      const accelerator = formatKeyToAccelerator(event)
      if (!accelerator) return
      const target = recordingAction
      setRecordingAction(null)
      void onUpdateShortcut(target, accelerator)
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [open, recordingAction, onUpdateShortcut])

  const duplicateActions = useMemo(() => detectShortcutDuplicates(shortcuts), [shortcuts])

  const captureShortcut = useMemo(
    () => shortcuts.find((item) => item.action === 'capture')?.accelerator ?? 'F1',
    [shortcuts],
  )

  const activeSummary = useMemo(
    () => getTranslatorDisplayName(selectedTranslator, config, meta.providerMeta),
    [selectedTranslator, config, meta.providerMeta],
  )

  const llmChoices = useMemo(() => config.providers.slice(0, 4), [config.providers])

  if (!open) return null

  async function handleFinish(action: 'capture' | 'tray' | 'skip') {
    if (submitting) return
    setSubmitting(true)
    try {
      await onFinish(action)
    } finally {
      setSubmitting(false)
    }
  }

  const isSelected = (kind: ActiveTranslator['kind'], id: string) =>
    selectedTranslator.kind === kind && selectedTranslator.id === id

  return (
    <div className="onboarding-backdrop" role="dialog" aria-modal="true" aria-labelledby="onboarding-title">
      <div className="onboarding-modal glass">
        <header className="onboarding-header">
          <div className="onboarding-brand">
            <span className="badge accent">瞬墨 · SnapInk</span>
            <h2 id="onboarding-title">欢迎使用瞬墨，30 秒完成初始化</h2>
          </div>
          <button
            type="button"
            className="btn ghost"
            disabled={submitting}
            onClick={() => void handleFinish('skip')}
          >
            跳过引导
          </button>
        </header>

        <nav className="onboarding-steps" aria-label="引导步骤">
          {STEP_META.map((item, idx) => {
            const state = idx < step ? 'done' : idx === step ? 'current' : 'upcoming'
            return (
              <button
                key={item.title}
                type="button"
                className={`onboarding-step-pill is-${state}`}
                aria-current={idx === step ? 'step' : undefined}
                onClick={() => setStep(idx as OnboardingStep)}
              >
                <span className="onboarding-step-index">
                  {state === 'done' ? <ToolIcon name="check" /> : idx + 1}
                </span>
                <span className="onboarding-step-text">
                  <strong>{item.title}</strong>
                  <small>{item.subtitle}</small>
                </span>
              </button>
            )
          })}
        </nav>

        <div className="onboarding-body">
          {errorMessage && (
            <div className="alert-banner" role="alert" style={{ marginBottom: 12 }}>
              <span className="alert-banner-main">
                <ToolIcon name="alert" />
                <span>{errorMessage}</span>
              </span>
            </div>
          )}
          {step === 0 && (
            <div className="onboarding-panel">
              <div className="onboarding-panel-head">
                <h3>第 1 步 · 确认核心全局快捷键</h3>
                <p>默认热键已自动注册，若与其他软件冲突会高亮提醒，可点击「修改」当场替换。</p>
              </div>

              {(conflictBanner || conflictActions.size > 0 || duplicateActions.size > 0) && (
                <div className="alert-banner" role="alert">
                  <span className="alert-banner-main">
                    <ToolIcon name="alert" />
                    <span>
                      {conflictBanner || '检测到部分快捷键存在冲突，建议点击对应项的「修改」更换组合键。'}
                    </span>
                  </span>
                </div>
              )}

              <div className="onboarding-shortcut-list">
                {ACTION_META.map(({ action, label, defaultAccelerator }) => {
                  const current =
                    shortcuts.find((item) => item.action === action)?.accelerator ?? defaultAccelerator
                  const recording = recordingAction === action
                  const hasConflict = conflictActions.has(action) || duplicateActions.has(action)
                  return (
                    <div
                      key={action}
                      className={`shortcut-row${hasConflict ? ' is-conflict' : ''}`}
                    >
                      <div className="onboarding-shortcut-info">
                        <div className="shortcut-name">
                          <span>{label}</span>
                          {hasConflict && <span className="badge error">冲突</span>}
                        </div>
                        <span className="field-hint">默认 {defaultAccelerator}</span>
                      </div>
                      <div className="shortcut-controls">
                        <span className={`kbd-pill${recording ? ' recording' : ''}`}>
                          {recording ? '按下新组合键…' : current}
                        </span>
                        <button
                          type="button"
                          className="btn"
                          onClick={() => setRecordingAction(recording ? null : action)}
                        >
                          {recording ? '取消' : '修改'}
                        </button>
                      </div>
                    </div>
                  )
                })}
              </div>
            </div>
          )}

          {step === 1 && (
            <div className="onboarding-panel">
              <div className="onboarding-panel-head">
                <h3>第 2 步 · 选择默认翻译引擎</h3>
                <p>无需先申请 API Key，使用免 Key 极速机翻即可装完立刻翻译；后续随时可在翻译窗顶部秒切。</p>
              </div>

              <div className="onboarding-engine-group">
                <div className="onboarding-group-label">极速机翻（推荐 · 免 Key 开箱即用）</div>
                <div className="onboarding-engine-grid">
                  <button
                    type="button"
                    className={`onboarding-engine-card${isSelected('traditional', 'bing') ? ' is-selected' : ''}`}
                    aria-pressed={isSelected('traditional', 'bing')}
                    onClick={() => void onSelectTranslator({ kind: 'traditional', id: 'bing' })}
                  >
                    <div className="onboarding-engine-top">
                      <span className="onboarding-engine-name">
                        <ToolIcon name="bolt" />
                        <span>微软 Bing 翻译</span>
                      </span>
                      <span className="badge ok">推荐 · 免 Key</span>
                    </div>
                    <p>免 API Key 立刻可用，国内直连低延迟，适合日常截屏与划词翻译。</p>
                  </button>

                  <button
                    type="button"
                    className={`onboarding-engine-card${isSelected('traditional', 'google') ? ' is-selected' : ''}`}
                    aria-pressed={isSelected('traditional', 'google')}
                    onClick={() => void onSelectTranslator({ kind: 'traditional', id: 'google' })}
                  >
                    <div className="onboarding-engine-top">
                      <span className="onboarding-engine-name">
                        <ToolIcon name="globe" />
                        <span>Google 翻译</span>
                      </span>
                      <span className="badge accent">免费 · 免 Key</span>
                    </div>
                    <p>免密钥极速机翻，语种覆盖全面，长短句响应敏捷。</p>
                  </button>
                </div>
              </div>

              {llmChoices.length > 0 && (
                <div className="onboarding-engine-group">
                  <div className="onboarding-group-label">或切换到大模型引擎（高质 / 流式输出）</div>
                  <div className="onboarding-engine-grid">
                    {llmChoices.map((provider) => {
                      const selected = isSelected('llm', provider.id)
                      const needsKey = providerRequiresApiKey(provider, meta.providerMeta)
                      const hasKey = !needsKey || Boolean(secretStatus[provider.id])
                      return (
                        <button
                          key={provider.id}
                          type="button"
                          className={`onboarding-engine-card${selected ? ' is-selected' : ''}`}
                          aria-pressed={selected}
                          onClick={() => void onSelectTranslator({ kind: 'llm', id: provider.id })}
                        >
                          <div className="onboarding-engine-top">
                            <span className="onboarding-engine-name">
                              <ToolIcon name="sparkles" />
                              <span>{inferProviderLabel(provider, meta.providerMeta)}</span>
                            </span>
                            <span className={`badge ${hasKey ? 'ok' : 'warn'}`}>
                              {hasKey ? '已就绪' : '稍后填 Key'}
                            </span>
                          </div>
                          <p>模型：{provider.model}（可在设置中心填写 API Key 后启用高质量流式翻译）</p>
                        </button>
                      )
                    })}
                  </div>
                </div>
              )}
            </div>
          )}

          {step === 2 && (
            <div className="onboarding-panel">
              <div className="onboarding-ready-hero">
                <div className="onboarding-ready-icon">
                  <ToolIcon name="shield" />
                </div>
                <h3>一切准备就绪！</h3>
                <p>
                  你现在可以立即体验截屏、贴图与免 Key 翻译，或让瞬墨静默驻留系统托盘随时待命。
                </p>
              </div>

              <div className="onboarding-summary-grid">
                <div className="onboarding-summary-item">
                  <small>默认翻译引擎</small>
                  <strong>{activeSummary.label}</strong>
                  <span className="badge ok">{activeSummary.kindTag}</span>
                </div>
                <div className="onboarding-summary-item">
                  <small>截屏 / 翻译热键</small>
                  <strong>
                    {captureShortcut} ·{' '}
                    {shortcuts.find((s) => s.action === 'translate')?.accelerator ?? 'Alt+T'}
                  </strong>
                  <span className="badge accent">全局热键已就绪</span>
                </div>
              </div>

              <div className="onboarding-final-actions">
                <button
                  type="button"
                  className="btn primary onboarding-cta"
                  disabled={submitting}
                  onClick={() => void handleFinish('capture')}
                >
                  <ToolIcon name="camera" />
                  <span>试截一张图（{captureShortcut}）</span>
                </button>
                <button
                  type="button"
                  className="btn onboarding-cta"
                  disabled={submitting}
                  onClick={() => void handleFinish('tray')}
                >
                  <ToolIcon name="check" />
                  <span>完成并静默驻留托盘</span>
                </button>
              </div>
            </div>
          )}
        </div>

        <footer className="onboarding-footer">
          <span className="field-hint">
            第 {step + 1} / 3 步 · 完成后不再重复弹出（可在设置中重新打开）
          </span>
          <div className="onboarding-footer-actions">
            {step > 0 && (
              <button
                type="button"
                className="btn"
                disabled={submitting}
                onClick={() => setStep((current) => prevOnboardingStep(current))}
              >
                <ToolIcon name="chevron-left" />
                <span>上一步</span>
              </button>
            )}
            {step < 2 && (
              <button
                type="button"
                className="btn primary"
                disabled={submitting}
                onClick={() => setStep((current) => nextOnboardingStep(current))}
              >
                <span>下一步</span>
                <ToolIcon name="chevron-right" />
              </button>
            )}
          </div>
        </footer>
      </div>
    </div>
  )
}
