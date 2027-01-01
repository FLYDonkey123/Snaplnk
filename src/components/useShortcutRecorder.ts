import { useEffect, useRef, useState } from 'react'
import { formatKeyToAccelerator } from '../engine/configModel'
import { bindingStatus, recording, updateShortcut } from '../ipc/config'
import { errorText } from '../ipc/client'
import type { Action, BindingStatus } from '../types/ipc'

const reasons = { invalid: '格式无效', duplicate: '内部重复', reserved: '划词保留键', systemOccupied: '系统占用', rollbackFailed: '回滚失败', paused: '录入暂停' }

export function useShortcutRecorder(scope: string, notify: (message: string) => void) {
  const [action, show] = useState<Action | null>(null)
  const [hint, hintText] = useState('')
  const [failure, report] = useState<string | null>(null)
  const [rows, setRows] = useState<BindingStatus[]>([])
  const current = useRef<Action | null>(null)
  const ready = useRef(false)
  const busy = useRef(false)
  const queue = useRef(Promise.resolve())
  const revision = useRef(0)

  async function refresh() {
    const seq = ++revision.current
    try {
      const status = await bindingStatus()
      if (seq === revision.current && !current.current) setRows(status)
    } catch (e) { report(errorText(e)) }
  }

  function end(candidate?: string) {
    const target = current.current
    if (!target) return
    current.current = null
    ready.current = false
    show(null)
    busy.current = true
    queue.current = queue.current.then(async () => {
      try {
        await recording(false)
        if (candidate) {
          await updateShortcut({ action: target, accelerator: candidate })
          notify('快捷键已更新为 ' + candidate)
        }
      } catch (e) {
        report((candidate ? '候选键 ' + candidate + ' 设置失败，' : '恢复快捷键失败，') + errorText(e))
      } finally {
        await refresh()
        busy.current = false
      }
    })
  }

  function start(next: Action | null) {
    if (busy.current) return
    if (!next) return end()
    report(null)
    show(next)
    current.current = next
    hintText(ready.current ? '请按下快捷键…' : '正在暂停全局热键…')
    if (ready.current) return
    queue.current = queue.current.then(async () => {
      if (!current.current || ready.current) return
      try {
        await recording(true)
        if (current.current) {
          ready.current = true
          hintText('请按下快捷键…')
        }
      } catch (e) { report(errorText(e)); end() }
    })
  }

  useEffect(() => {
    const cancel = () => end()
    const keydown = (e: KeyboardEvent) => {
      if (!current.current && !busy.current) return
      e.preventDefault()
      e.stopImmediatePropagation()
      if (e.repeat || !current.current) return
      if (e.key === 'Escape' || e.code === 'Escape') return end()
      if (!ready.current || ['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) return
      const key = formatKeyToAccelerator(e)
      if (!key || key === 'Ctrl+C') {
        hintText(key ? 'Ctrl+C 为划词保留' : '不支持此键，请用组合键或 F1–F24')
        return
      }
      end(key)
    }
    void refresh()
    window.addEventListener('keydown', keydown, true)
    window.addEventListener('blur', cancel)
    window.addEventListener('pagehide', cancel)
    document.addEventListener('visibilitychange', cancel)
    return () => {
      cancel()
      window.removeEventListener('keydown', keydown, true)
      window.removeEventListener('blur', cancel)
      window.removeEventListener('pagehide', cancel)
      document.removeEventListener('visibilitychange', cancel)
    }
  }, [scope])
  let warning = ''
  const errors = new Map<Action, string>()
  for (const row of rows) {
    if (row.error && row.error !== 'paused') {
      const reason = reasons[row.error] + (row.actual.length ? '，实际 ' + row.actual.join(' / ') : '')
      if (!row.bound) errors.set(row.action, reason)
      else warning = reason
    }
  }
  return { action, start, hint, failure: failure || warning || null, report, errors, rows, refresh, cancel: () => end() }
}
export type ShortcutRecorder = ReturnType<typeof useShortcutRecorder>
